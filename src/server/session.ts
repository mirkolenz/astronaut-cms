/**
 * The editor's session, sealed into a cookie the browser cannot read.
 * The provider token lives only here, encrypted and HttpOnly, so script in the admin has nothing portable to steal.
 * Stateless, so a serverless deployment needs no store. What a cookie grants is re-checked, see `checkAccess` in `handler.ts`.
 * A JWE (`dir` + A256GCM) gives an `exp` the server enforces and an `aud` that makes each token kind unusable as another.
 */
import { EncryptJWT } from "jose/jwt/encrypt";
import { jwtDecrypt } from "jose/jwt/decrypt";
import { z } from "astro/zod";

export const SESSION_COOKIE = "astronaut_cms_session";

/** Renewed this long before the provider token lapses, so a request never races it. */
const REFRESH_MARGIN_MS = 60_000;

/** Hostnames as `URL` spells them, IPv6 in brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether a request was addressed to this machine by a name no DNS answer can redirect, subdomains of `localhost` included (RFC 6761). */
export const isLoopback = ({ hostname }: URL): boolean =>
  LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");

/** Who issued the token, so one verifier can refuse a well-formed foreign one. */
const ISSUER = "astronaut-cms";

/** What a token is for. Every kind shares one key, so the audience keeps a session from verifying as a sign-in cookie. */
type TokenAudience = "session" | "oauth-login";

/** A provider username, which names the editor's draft branch, so one that would make an invalid ref is ruled out. */
const editorLogin = z
  .string()
  .regex(/^\w[\w.-]*$/)
  .refine((login) => !login.includes("..") && !login.endsWith(".") && !login.endsWith(".lock"));

export const editorIdentity = z.object({
  /** The provider's numeric account id survives a username change. */
  id: z.int().nonnegative(),
  /** Also part of the actor because it names the editor's draft branch. */
  login: editorLogin,
});

export type EditorIdentity = z.infer<typeof editorIdentity>;

export const editorActor = ({ id, login }: EditorIdentity): string => `${id}:${login}`;

export const sessionSchema = editorIdentity.extend({
  /** The provider API credential. */
  token: z.string(),
  /** Present when the provider issues expiring tokens. */
  refreshToken: z.string().optional(),
  /** Epoch milliseconds, absent when the token does not expire. */
  expiresAt: z.number().optional(),
  /** When the editor's repository access was last confirmed, carried in the cookie so the check is once per editor per window, not per warm instance. */
  checkedAt: z.number().optional(),
  /** When the editor signed in, carried through renewals so a session ends after its maximum age however often it is used. */
  signedInAt: z.number(),
});

export type Session = z.infer<typeof sessionSchema>;

/** What the sign-in cookie carries: the verifier, whose challenge is the `state`, and the admin page to return to. */
export const loginSchema = z.object({ verifier: z.string(), returnTo: z.string().optional() });

export type Login = z.infer<typeof loginSchema>;

/** Separates this key from whatever else the same secret is used for. */
const KEY_INFO = new TextEncoder().encode("astronaut-cms session v2");

// The secret is fixed for the instance, so deriving is not repeated per request.
let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function sealingKey(secret: string): Promise<CryptoKey> {
  if (cachedKey?.secret !== secret) {
    const key = crypto.subtle
      .importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"])
      .then((material) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: KEY_INFO },
          material,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      );

    cachedKey = { secret, key };
  }

  return cachedKey.key;
}

/** Encrypts a payload so the browser can carry it but never read it. */
export async function issue(
  audience: TokenAudience,
  claims: Record<string, unknown>,
  secret: string,
  ttlMs: number,
): Promise<string> {
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(Math.floor((Date.now() + ttlMs) / 1000))
    .encrypt(await sealingKey(secret));
}

/** What a token carries, or null for every failure alike, since telling them apart is a way to probe the key. */
export async function verify<T>(
  audience: TokenAudience,
  token: string,
  secret: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  try {
    const { payload } = await jwtDecrypt(token, await sealingKey(secret), {
      issuer: ISSUER,
      audience,
      requiredClaims: ["exp"],
    });

    return schema.parse(payload);
  } catch {
    return null;
  }
}

interface CookieOptions {
  name: string;
  url: URL;
  path: string;
  /** Omitted to expire the cookie, which is what signing out is. */
  value?: string;
  /** How long a cookie with a value lasts. */
  maxAgeMs: number;
  /** `Strict` unless the cookie has to arrive with the redirect back from the provider. */
  sameSite: "Strict" | "Lax";
}

/** A `Set-Cookie` for one of the CMS's own cookies, scoped to the CMS API so the site's pages never carry it. */
export function cmsCookie({ name, url, path, value, maxAgeMs, sameSite }: CookieOptions): string {
  const attributes = [
    `${name}=${value ?? ""}`,
    `Path=${path}`,
    "HttpOnly",
    `SameSite=${sameSite}`,
    `Max-Age=${value ? Math.floor(maxAgeMs / 1000) : 0}`,
  ];

  // By host rather than scheme, which a TLS-terminating proxy may rewrite. Only loopback is exempt.
  if (!isLoopback(url)) attributes.push("Secure");

  return attributes.join("; ");
}

/** Whether the provider token is close enough to lapsing to be renewed now. */
export function needsRefresh(session: Session): boolean {
  return session.expiresAt != null && session.expiresAt - REFRESH_MARGIN_MS <= Date.now();
}

/** Methods a request may use to arrive by direct navigation, a bookmark or a typed URL. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** Refuses a request a third-party page made on the editor's behalf. A direct navigation may only read. */
export function isSameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");

  if (origin != null && origin !== url.origin) return false;

  // `none` is a navigation the user started, which only reads.
  if (site) return site === "same-origin" || (site === "none" && SAFE_METHODS.has(request.method));

  return origin != null || SAFE_METHODS.has(request.method);
}
