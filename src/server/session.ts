/**
 * The editor's session, sealed into a cookie the browser cannot read.
 * The provider token lives only here, encrypted and HttpOnly, so script in the admin has nothing portable to steal.
 * What a cookie grants is re-checked, see `checkAccess` in `authentication.ts`.
 */
import type { JWTPayload } from "jose";
import { z } from "astro/zod";
import type { ServerSessionConfig } from "@/integration/types";
import { readCookie } from "@/shared/http";
import { isLoopback } from "@/shared/url";
import { createSeal, type SealingKey } from "@/server/seal";
import type { DevBranch } from "@/server/storage/dev-branch";

const MAX_COOKIE_BYTES = 4096;

/** How long after its last renewal an unused sign-in ends, and with it any old copy of its token. */
const IDLE_MS = 14 * 24 * 60 * 60_000;

/** Renewed this long before the provider token lapses, so a request never races it. */
const REFRESH_MARGIN_MS = 60_000;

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

export type SessionKey = SealingKey<"session" | "oauth-login">;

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

/** All cookies stay on the API path, so none reaches the site's own pages. Only the one needed on the OAuth callback uses Lax. */
export function createCookies(path: string, { maxAgeMs }: Pick<ServerSessionConfig, "maxAgeMs">) {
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
    audience: "session" | "oauth-login",
    schema: z.ZodType<T>,
    since?: (claims: T) => number,
  ) {
    const { seal, open } = createSeal(audience, schema);

    return {
      clear,

      /** Bound the token before looking up the secret or deriving a key. */
      read(request: Request) {
        const value = read(request);

        return value && value.length <= MAX_COOKIE_BYTES ? value : undefined;
      },

      async issue(url: URL, key: SessionKey, claims: T): Promise<string> {
        const now = Date.now();
        const expiry = Math.min((since?.(claims) ?? now) + lifetime, now + IDLE_MS);

        return set(url, await seal(key, claims, expiry), expiry - now);
      },

      async verify(key: SessionKey, token: string): Promise<T | null> {
        const claims = await open(key, token);

        // Renewals change iat. A shorter session still runs from the original sign-in.
        if (claims && since && since(claims) + lifetime <= Date.now()) return null;

        return claims;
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
