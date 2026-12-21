/**
 * The editor's session, sealed into a cookie the browser cannot read.
 *
 * The provider token lives here and nowhere else: it is encrypted with a key the
 * deployment derives, handed back as an HttpOnly cookie, and only ever decrypted
 * inside a server route. That is the whole point of the architecture. Script
 * running in the admin can act as the editor while the tab is open, but it has
 * nothing portable to steal.
 *
 * Stateless on purpose. A serverless deployment needs no KV, no database and no
 * sticky instance, and the cost is that the cookie itself cannot be torn up
 * before it expires. What it grants can be: see `checkAccess` in `handler.ts`.
 *
 * The format is a JWE (`dir` + A256GCM) rather than a bare AES-GCM blob. Same
 * primitive, standard envelope, which buys the two things a hand-rolled seal
 * has to be talked into: an `exp` the *server* enforces, so a copied cookie
 * value stops working whatever the browser does with `Max-Age`, and an `aud`
 * that makes each kind of token structurally unusable as another. It is also
 * what MCP's authorization codes and access tokens will be issued as, so there
 * is one token mechanism rather than two.
 */
import { EncryptJWT } from "jose/jwt/encrypt";
import { jwtDecrypt } from "jose/jwt/decrypt";
import { z } from "astro/zod";

export const SESSION_COOKIE = "astronaut_cms_session";

/** Renewed this long before the provider token lapses, so a request never races it. */
const REFRESH_MARGIN_MS = 60_000;

/** Hostnames as `URL` spells them, IPv6 in brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a request was addressed to this machine by a name no DNS answer can
 * redirect, which is what lets the dev server trust whoever reaches it. That
 * includes every subdomain of `localhost`, such as an admin host, see RFC 6761.
 */
export const isLoopback = ({ hostname }: URL): boolean =>
  LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");

/** Who issued the token, so one verifier can refuse a well-formed foreign one. */
const ISSUER = "astronaut-cms";

/**
 * What a token is *for*. Every kind the CMS issues shares one key, so without
 * this a session would verify as a sign-in cookie and (once MCP lands) an
 * authorization code would verify as an access token. Binding the audience
 * makes that structural rather than a matter of which fields each reader
 * happens to check.
 */
type TokenAudience = "session" | "oauth-login";

/**
 * A provider username, which names the editor's draft branch. Both providers
 * already restrict usernames to these characters, so this only rules out a
 * name that would make an invalid or unexpected ref.
 */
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
  /** The provider API credential. The only thing here worth protecting. */
  token: z.string(),
  /** Present when the provider issues expiring tokens (a GitHub App always does). */
  refreshToken: z.string().optional(),
  /** Epoch milliseconds, absent when the token does not expire. */
  expiresAt: z.number().optional(),
  /**
   * When the editor's repository access was last confirmed, in epoch
   * milliseconds. Carried in the cookie rather than in instance memory so the
   * check is made once per editor per window across the whole deployment, not
   * once per warm instance. On a serverless host most requests land somewhere
   * cold, and the check is an outbound round trip on the critical path of every
   * one of them. See `checkAccess` in `handler.ts`.
   */
  checkedAt: z.number().optional(),
  /**
   * When the editor signed in, in epoch milliseconds. A renewal carries it on,
   * so a session ends `maxAgeSeconds` after sign-in however often it is used.
   */
  signedInAt: z.number(),
});

export type Session = z.infer<typeof sessionSchema>;

/**
 * What the sign-in cookie carries. The verifier is its only secret: the challenge
 * derived from it is what the provider echoes back as `state`, so there is no
 * second one to mint, to carry, or to keep in step with it. `returnTo` is the
 * admin page the sign-in started from, checked before it was sealed in.
 */
export const loginSchema = z.object({ verifier: z.string(), returnTo: z.string().optional() });

export type Login = z.infer<typeof loginSchema>;

/**
 * Separates this key from whatever else the same secret is used for. HKDF is
 * what makes reusing a secret the deployment already spends elsewhere sound,
 * since the derived key reveals nothing about its input (see `sessionSecret`
 * in `handler.ts`).
 */
const KEY_INFO = new TextEncoder().encode("astronaut-cms session v2");

// Deriving is a KDF call per request otherwise, and the secret is fixed for the
// life of the instance, or for one editor at a time behind an access proxy.
let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function sealingKey(secret: string): Promise<CryptoKey> {
  if (cachedKey?.secret !== secret) {
    const key = crypto.subtle
      .importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"])
      .then((material) =>
        crypto.subtle.deriveKey(
          // No salt: `info` carries the whole of the domain separation.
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

/**
 * What a token carries, or null when it carries nothing this deployment issued
 * for this purpose. Every failure reads the same way. Tampered, expired, sealed
 * with a rotated secret, issued for another audience, or not matching the schema
 * are all "nothing there", because telling them apart is a way to probe the key.
 */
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
  /** Where the cookie applies; see {@link cmsCookie}. */
  path: string;
  /** Omitted to expire the cookie, which is what signing out is. */
  value?: string;
  /** How long a cookie with a value lasts. */
  maxAgeMs: number;
  /**
   * `Strict` unless the cookie has to arrive with the top-level redirect back
   * from the provider, which only the sign-in cookie has to.
   */
  sameSite: "Strict" | "Lax";
}

/**
 * A `Set-Cookie` for one of the CMS's own cookies.
 *
 * `path` is the caller's to decide; both callers scope it to the CMS API, so the
 * cookie is never attached to a request for the site's own pages. That is only
 * possible because the admin page reads no session (see `astro/admin.astro`): a
 * page that had to would need the cookie scoped wide enough to reach it.
 */
export function cmsCookie({ name, url, path, value, maxAgeMs, sameSite }: CookieOptions): string {
  const attributes = [
    `${name}=${value ?? ""}`,
    `Path=${path}`,
    "HttpOnly",
    `SameSite=${sameSite}`,
    `Max-Age=${value ? Math.floor(maxAgeMs / 1000) : 0}`,
  ];

  // Decided by the host rather than the scheme, which a TLS-terminating proxy
  // may rewrite to http. Only loopback is exempt, since some browsers drop a
  // Secure cookie on a plain-http dev server, so a deployment without TLS fails
  // to sign in rather than sending the cookie in the clear.
  if (!isLoopback(url)) attributes.push("Secure");

  return attributes.join("; ");
}

/** Whether the provider token is close enough to lapsing to be renewed now. */
export function needsRefresh(session: Session): boolean {
  return session.expiresAt != null && session.expiresAt - REFRESH_MARGIN_MS <= Date.now();
}

/** Methods a request may use to arrive by direct navigation, a bookmark or a typed URL. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Refuses a request that a third-party page made on the editor's behalf.
 *
 * Cookie authentication is ambient: the browser attaches the cookie to any
 * request to this origin, whoever caused it, and the sign-in cookie's
 * `SameSite=Lax` still sends it with a cross-site top-level `GET`. So every CMS request is held to this, not
 * only the ones that change something. A direct navigation may only read.
 */
export function isSameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");

  if (origin != null && origin !== url.origin) return false;

  // Sent by every current browser. `none` is a navigation the user started,
  // which only ever reads.
  if (site) return site === "same-origin" || (site === "none" && SAFE_METHODS.has(request.method));

  return origin != null || SAFE_METHODS.has(request.method);
}
