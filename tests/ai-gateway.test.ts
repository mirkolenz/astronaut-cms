import { expect, it } from "vitest";
import { gatewayEndpoint, gatewayEnv } from "@/ai/gateway";

it("resolves a gateway's address and key from its sources", () => {
  const env: Record<string, string> = {
    OPENAI_BASE_URL: "https://netlify.test",
    OPENAI_API_KEY: "k",
  };
  const read = (source: { env: string } | { header: string }) =>
    "env" in source ? env[source.env] : undefined;

  expect(gatewayEnv({ type: "netlify" })).toEqual(["OPENAI_BASE_URL", "OPENAI_API_KEY"]);
  expect(gatewayEndpoint({ type: "netlify" }, read)).toEqual({
    url: "https://netlify.test/v1/chat/completions",
    headers: { authorization: "Bearer k" },
  });
  expect(gatewayEndpoint({ type: "custom", baseUrl: "http://localhost:1234/v1" }, read)).toEqual({
    url: "http://localhost:1234/v1/chat/completions",
    headers: {},
  });
  expect(() => gatewayEndpoint({ type: "netlify" }, () => undefined)).toThrow("OPENAI_BASE_URL");
});
