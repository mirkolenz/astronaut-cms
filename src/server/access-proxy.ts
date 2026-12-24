/**
 * The access proxy in front of the site, as the CMS checks it. A proxy only guards the hostnames it knows,
 * so every request has to carry the identity it signs, and a session is bound to the one it started under.
 */
import { createRemoteJWKSet } from "jose/jwks/remote";
import { jwtVerify } from "jose/jwt/verify";
import { server as serverConfig } from "virtual:astronaut-cms/server";
import { HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";

const { access, adminOrigin } = serverConfig;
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

/** The adapter can see HTTP behind TLS termination. Only the configured host gets its public scheme. */
export async function adminRequest(request: Request) {
  const url = new URL(request.url);

  if (origin) {
    if (url.host !== origin.host) throw new AdminAccessError("adminHost");

    url.protocol = origin.protocol;
  }

  return { url, subject: await proxySubject(request) };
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
    });

    if (typeof payload.sub === "string" && payload.sub.trim()) return payload.sub;
  } catch (err) {
    // The operator's to see, a wrong audience say, never the caller's.
    console.warn("[astronaut-cms] Refused an access proxy token:", errorMessage(err, "invalid"));
  }

  throw new AdminAccessError("accessProxy");
}
