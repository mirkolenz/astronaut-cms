import { expect, it } from "vitest";
import { gatewayEndpoint, gatewayEnv } from "@/ai/gateway";

it("resolves a gateway's address and key from its sources", () => {
  const env: Record<string, string> = {
    NETLIFY_AI_GATEWAY_URL: "https://netlify.test/.netlify/ai",
    NETLIFY_AI_GATEWAY_KEY: "k",
  };
  const read = (source: { env: string } | { header: string }) =>
    "env" in source ? env[source.env] : undefined;

  expect(gatewayEnv({ type: "netlify" })).toEqual([
    "NETLIFY_AI_GATEWAY_URL",
    "NETLIFY_AI_GATEWAY_KEY",
  ]);
  expect(gatewayEndpoint({ type: "netlify" }, read)).toEqual({
    url: "https://netlify.test/.netlify/ai/v1/chat/completions",
    headers: { authorization: "Bearer k" },
  });
  expect(gatewayEndpoint({ type: "custom", baseUrl: "http://localhost:1234/v1" }, read)).toEqual({
    url: "http://localhost:1234/v1/chat/completions",
    headers: {},
  });
  expect(() => gatewayEndpoint({ type: "netlify" }, () => undefined)).toThrow(
    "NETLIFY_AI_GATEWAY_URL",
  );
});

it("keys Vercel by the first credential present and Cloudflare by its gateway id", () => {
  const read =
    (env: Record<string, string>, header?: string) =>
    (source: { env: string } | { header: string }) =>
      "env" in source ? env[source.env] : header;

  expect(gatewayEndpoint({ type: "vercel" }, read({}, "oidc"))).toEqual({
    url: "https://ai-gateway.vercel.sh/v1/chat/completions",
    headers: { authorization: "Bearer oidc" },
  });
  expect(
    gatewayEndpoint({ type: "vercel" }, read({ AI_GATEWAY_API_KEY: "explicit" }, "oidc")).headers,
  ).toEqual({ authorization: "Bearer explicit" });
  expect(
    gatewayEndpoint(
      { type: "cloudflare", accountId: "acc" },
      read({ ASTRONAUT_CMS_AI_API_KEY: "t" }),
    ),
  ).toEqual({
    url: "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/chat/completions",
    headers: { authorization: "Bearer t", "cf-aig-gateway-id": "default" },
  });
});
