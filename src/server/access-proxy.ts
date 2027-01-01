/**
 * Verify the public host and proxy identity for the admin HTML and API.
 */
import { createRemoteJWKSet } from "jose/jwks/remote";
import { jwtVerify } from "jose/jwt/verify";
import { server as serverConfig } from "virtual:astronaut-cms/server";
import { DEV_ADMIN_HOST } from "@/shared/auth";
import { HttpError } from "@/server/errors";

const { access, adminOrigin, devMount } = serverConfig;
const origin = adminOrigin && new URL(adminOrigin);

const denials = {
  adminHost: "Unexpected admin host. Open the admin at its configured address.",
  accessProxy: "Access proxy verification failed. Sign in through the access proxy and try again.",
};

/** Only these fixed messages and reason codes can reach the denial page and security logs. */
export class AdminAccessError extends HttpError {
  readonly reason: keyof typeof denials;

  constructor(reason: keyof typeof denials) {
    super(denials[reason], "forbidden");
    this.reason = reason;
  }
}

/** Where a request came in, refused under any other host. The adapter can see HTTP behind TLS termination, so it gets its public scheme. */
export function adminUrl(request: Request): URL {
  const url = new URL(request.url);

  if (origin) {
    if (url.host !== origin.host) throw new AdminAccessError("adminHost");

    url.protocol = origin.protocol;
  }

  if (devMount) {
    // The dev server has the routes of the admin on the host of the site as well.
    if (url.hostname !== DEV_ADMIN_HOST) throw new AdminAccessError("adminHost");

    url.pathname = url.pathname.slice(devMount.length);
  }

  return url;
}

/** Whom the access proxy let through. Only its check makes one, so nothing that asks for one runs ahead of it. */
export class ProxyIdentity {
  // Private to the language, so the compiler takes no object of the same shape for one.
  readonly #subject: string | null;

  private constructor(subject: string | null) {
    this.#subject = subject;
  }

  /** Null where no proxy is configured. */
  get subject(): string | null {
    return this.#subject;
  }

  static async verify(request: Request): Promise<ProxyIdentity> {
    return new ProxyIdentity(await proxySubject(request));
  }
}

// The keys are fetched on first use and again when a token names a rotated one.
const proxy = access && { ...access, keys: createRemoteJWKSet(new URL(access.jwksUrl)) };

/** Who the proxy says is asking, null where none is configured. Refuses a missing, forged, expired, foreign or nameless token. */
async function proxySubject(request: Request): Promise<string | null> {
  if (!proxy) return null;

  const token = request.headers.get(proxy.header);

  if (!token) throw new AdminAccessError("accessProxy");

  try {
    const { payload } = await jwtVerify(token, proxy.keys, {
      issuer: proxy.issuer,
      audience: proxy.audience,
      requiredClaims: ["exp", "sub"],
      // For clocks that differ, in seconds.
      clockTolerance: 30,
    });

    if (typeof payload.sub === "string" && payload.sub.trim()) return payload.sub;
  } catch {
    // Keep verification failures indistinguishable from a missing identity.
  }

  throw new AdminAccessError("accessProxy");
}
