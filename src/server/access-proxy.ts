/**
 * The access proxy in front of the site, as the CMS checks it. A proxy only guards the hostnames it knows,
 * so every request has to carry the identity it signs, and a session is bound to the one it started under.
 */
import { createRemoteJWKSet } from "jose/jwks/remote";
import { jwtVerify } from "jose/jwt/verify";
import { server as serverConfig } from "virtual:astronaut-cms/server";
import { HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";

const { access } = serverConfig;

// The keys are fetched on first use and again when a token names a rotated one.
const proxy = access && { ...access, keys: createRemoteJWKSet(new URL(access.jwksUrl)) };

const refused = () =>
  new HttpError("The CMS only answers requests that come through its access proxy.", "forbidden");

/** Who the proxy says is asking, null where none is configured. Refuses a missing, forged, expired, foreign or nameless token. */
export async function proxySubject(request: Request): Promise<string | null> {
  if (!proxy) return null;

  const token = request.headers.get(proxy.header);

  if (!token) throw refused();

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

  throw refused();
}
