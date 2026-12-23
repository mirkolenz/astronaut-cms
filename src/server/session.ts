/**
 * The editor's session, sealed into a cookie the browser cannot read.
 * The provider token lives only here, encrypted and HttpOnly, so script in the admin has nothing portable to steal.
 * Stateless, so a serverless deployment needs no store. What a cookie grants is re-checked, see `checkAccess` in `handler.ts`.
 * A JWE (`dir` + A256GCM) gives an `exp` the server enforces and an `aud` that makes each token kind unusable as another.
 */
import { hkdfSync } from "node:crypto";
import type { JWTPayload } from "jose";
import { EncryptJWT } from "jose/jwt/encrypt";
import { jwtDecrypt } from "jose/jwt/decrypt";
import { z } from "astro/zod";
import type { ServerSessionConfig } from "@/integration/types";
import { readCookie } from "@/shared/http";
import { isLoopback } from "@/shared/url";
import type { DevBranch } from "@/server/storage/dev-branch";

const MAX_COOKIE_BYTES = 4096;

/** Renewed this long before the provider token lapses, so a request never races it. */
const REFRESH_MARGIN_MS = 60_000;

/** Who issued the token, so one verifier can refuse a well-formed foreign one. */
const ISSUER = "astronaut-cms";
const JWE_HEADER = { alg: "dir", enc: "A256GCM" };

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

const sessionSchema = editorIdentity.extend({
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

export type Session = z.infer<typeof sessionSchema> & {
  /** What stands in for the repository in `astro dev`, which no cookie carries. */
  local?: DevBranch;
};

/** The context separates the cookie key from other uses of the same secret. */
export function sealingKey(secret: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", secret, "", "astronaut-cms session v2", 32));
}

/** All cookies stay on the API path. Only the two needed on the OAuth callback use Lax. */
export function createCookies(path: string, { maxAgeMs, knownBrowserMaxAgeMs }: ServerSessionConfig) {
  function cookie(name: string, lifetime: number, sameSite: "Strict" | "Lax") {
    function set(url: URL, value: string, ageMs = lifetime): string {
      const attributes = [
        `${name}=${value}`,
        `Path=${path}`,
        "HttpOnly",
        `SameSite=${sameSite}`,
        `Max-Age=${Math.max(0, Math.floor(ageMs / 1000))}`,
      ];

      // TLS can terminate upstream. Only loopback is exempt.
      if (!isLoopback(url)) attributes.push("Secure");

      return attributes.join("; ");
    }

    return {
      lifetime,
      set,
      clear: (url: URL) => set(url, "", 0),
      read: (request: Request) => readCookie(request.headers.get("cookie"), name),
    };
  }

  function sealed<T extends JWTPayload>(
    { read, set, clear, lifetime }: ReturnType<typeof cookie>,
    audience: string,
    schema: z.ZodType<T>,
    since?: (claims: T) => number,
  ) {
    return {
      clear,
      enabled: lifetime > 0,

      /** Bound the token before looking up the secret or deriving a key. */
      read(request: Request) {
        const value = read(request);

        return value && value.length <= MAX_COOKIE_BYTES ? value : undefined;
      },

      async issue(url: URL, key: Uint8Array, claims: T): Promise<string> {
        const now = Date.now();
        const expiry = (since?.(claims) ?? now) + lifetime;
        const token = await new EncryptJWT(claims)
          .setProtectedHeader(JWE_HEADER)
          .setIssuer(ISSUER)
          .setAudience(audience)
          .setIssuedAt()
          .setExpirationTime(Math.floor(expiry / 1000))
          .encrypt(key);

        return set(url, token, expiry - now);
      },

      async verify(key: Uint8Array, token: string): Promise<T | null> {
        if (!lifetime) return null;

        try {
          const { payload } = await jwtDecrypt(token, key, {
            keyManagementAlgorithms: [JWE_HEADER.alg],
            contentEncryptionAlgorithms: [JWE_HEADER.enc],
            issuer: ISSUER,
            audience,
            maxTokenAge: lifetime / 1000,
            requiredClaims: ["exp"],
          });
          const claims = schema.parse(payload);

          // Renewals change iat. A shorter session still runs from the original sign-in.
          if (since && since(claims) + lifetime <= Date.now()) return null;

          return claims;
        } catch {
          return null;
        }
      },
    };
  }

  return {
    session: sealed(
      cookie("astronaut_cms_session", maxAgeMs, "Strict"),
      "session",
      sessionSchema,
      (session) => session.signedInAt,
    ),
    login: sealed(
      cookie("astronaut_cms_login", 10 * 60_000, "Lax"),
      "oauth-login",
      z.object({ verifier: z.string(), returnTo: z.string().optional() }),
    ),
    knownBrowser: sealed(
      cookie("astronaut_cms_known_browser", knownBrowserMaxAgeMs, "Lax"),
      "known-browser",
      z.object({ browser: z.uuid() }),
    ),
    // A late renewal must not undo an explicit sign-out.
    signedOut: cookie("astronaut_cms_signed_out", maxAgeMs, "Strict"),
  };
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
