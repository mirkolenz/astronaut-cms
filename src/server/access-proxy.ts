/**
 * The access proxy in front of the site, as the CMS checks it.
 *
 * A proxy only guards the hostnames it was told about, while the same
 * deployment usually answers on others too: a `*.workers.dev` or preview
 * address, or the origin itself. So the CMS does not take the proxy's presence
 * on trust. Every request has to carry the identity the proxy signs, and a
 * session is bound to the one it was started under (see `handler.ts`).
 */
import { createRemoteJWKSet } from "jose/jwks/remote";
import { jwtVerify } from "jose/jwt/verify";
import { server as serverConfig } from "virtual:astronaut-cms/server";
import { HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";

const { access } = serverConfig;

// The keys are fetched on first use, kept for the instance, and fetched again
// when a token names a key the proxy has since rotated in.
const proxy = access && { ...access, keys: createRemoteJWKSet(new URL(access.jwksUrl)) };

const refused = () =>
  new HttpError("The CMS only answers requests that come through its access proxy.", "forbidden");

/**
 * Who the proxy says is asking, or null where no proxy is configured. Refuses a
 * request whose token is missing, forged, expired, issued for another
 * application, or names nobody, such as a proxy's machine credential.
 */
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
