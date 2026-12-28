/**
 * Where each gateway is and where the relay finds its credential. Server-only,
 * since the browser only ever talks to the relay.
 */
import type { ResolvedGateway } from "@/integration/types";
import { joinUrl } from "@/shared/url";

/** A server variable, or a header the platform adds to every request. */
export type Source = { env: string } | { header: string };

/** The key of a gateway whose platform injects none. Not `CLOUDFLARE_API_TOKEN`, which Wrangler deploys with. */
const AI_API_KEY_ENV = "ASTRONAUT_CMS_AI_API_KEY";

interface GatewaySpec {
  /** Base URL, or the variable holding it and the path below it. */
  base: string | { env: string; path: string };
  /** Headers the gateway needs that are not the credential. */
  headers: Record<string, string>;
  /** Tried in order, the first one set is the key. None set sends no key, as a local model server needs none. */
  keys: Source[];
}

function spec(gateway: ResolvedGateway): GatewaySpec {
  switch (gateway.type) {
    // Always injected, unlike `OPENAI_BASE_URL` and `OPENAI_API_KEY`, which a site may set for its own use.
    case "netlify":
      return {
        base: { env: "NETLIFY_AI_GATEWAY_URL", path: "v1" },
        headers: {},
        keys: [{ env: "NETLIFY_AI_GATEWAY_KEY" }],
      };
    case "vercel":
      return {
        base: "https://ai-gateway.vercel.sh/v1",
        headers: {},
        // An explicit key, otherwise the OIDC token Vercel sends with every request, then its build-time copy.
        keys: [
          { env: "AI_GATEWAY_API_KEY" },
          { header: "x-vercel-oidc-token" },
          { env: "VERCEL_OIDC_TOKEN" },
        ],
      };
    case "cloudflare":
      return {
        base: `https://api.cloudflare.com/client/v4/accounts/${gateway.accountId}/ai/v1`,
        headers: { "cf-aig-gateway-id": gateway.gatewayId ?? "default" },
        keys: [{ env: AI_API_KEY_ENV }],
      };
    case "custom":
      return { base: gateway.baseUrl, headers: {}, keys: [{ env: AI_API_KEY_ENV }] };
  }
}

/** Every environment variable the relay may read for a gateway, so the integration can declare them. */
export function gatewayEnv(gateway: ResolvedGateway): string[] {
  const { base, keys } = spec(gateway);

  return [base, ...keys].flatMap((source) =>
    typeof source !== "string" && "env" in source ? [source.env] : [],
  );
}

/** The chat completions URL of a gateway and the headers a request to it carries. */
export function gatewayEndpoint(
  gateway: ResolvedGateway,
  read: (source: Source) => string | undefined,
): { url: string; headers: Record<string, string> } {
  const { base, headers, keys } = spec(gateway);
  const [address, path] = typeof base === "string" ? [base, ""] : [read(base), base.path];

  if (!address)
    throw new Error(`The AI gateway needs ${typeof base === "string" ? "a base URL" : base.env}.`);

  const key = keys.values().map(read).find(Boolean);

  return {
    url: joinUrl(address, path, "chat/completions"),
    headers: { ...(key && { authorization: `Bearer ${key}` }), ...headers },
  };
}
