import { afterEach, expect, it, vi } from "vitest";
import { bounded, createRelay } from "@/ai/handler";
import type { AiServerConfig } from "@/integration/types";

const ai: AiServerConfig = {
  gateway: { type: "custom", baseUrl: "https://gateway.example.com/v1" },
  models: [{ id: "allowed" }],
  maxSteps: 4,
  limits: { maxRequestBytes: 1024, maxOutputTokens: 100 },
};

const relay = createRelay(ai);

const send = (caller: string, body = '{"model":"allowed"}'): Promise<Response> =>
  relay(
    new Request("https://site.example.com/ai/chat/completions", { method: "POST", body }),
    caller,
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("rejects a JSON null body", async () => {
  await expect(send("null-body-test", "null")).rejects.toMatchObject({ code: "invalid" });
});

it("passes streamed bytes through and caps each editor's requests per minute", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("answer")));

  for (let i = 0; i < 16; i++) {
    const response = await send("rate-test");

    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.text()).resolves.toBe("answer");
  }

  await expect(send("rate-test")).rejects.toMatchObject({ code: "rateLimited" });
});

it("keeps a gateway refusal's body out of the response and logs", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("Incorrect API key provided: sk-secret", { status: 401 })),
  );
  const log = vi.spyOn(console, "error").mockImplementationOnce(() => {});

  // Not a status the SDK retries, since asking again cannot fix a credential.
  await expect(send("gateway-error-test")).rejects.toMatchObject({
    code: "invalid",
    message: expect.not.stringContaining("sk-secret"),
  });
  expect(log).toHaveBeenLastCalledWith("[astronaut-cms] AI gateway returned HTTP 401.");
  log.mockRestore();
});

it("clamps every output field a request sets, or max_tokens when it sets none", () => {
  expect(bounded({ max_tokens: 10_000, max_completion_tokens: 50 }, 100)).toEqual({
    max_tokens: 100,
    max_completion_tokens: 50,
  });
  expect(bounded({ max_completion_tokens: "all" }, 100)).toEqual({ max_completion_tokens: 100 });
  expect(bounded({}, 100)).toEqual({ max_tokens: 100 });
});

it("forwards only the fields a chat completion needs, under the output ceiling", async () => {
  let forwarded: unknown;

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    forwarded = await new Response(init.body).json();

    return new Response("answer");
  });

  const response = await send(
    "forwarded-fields-test",
    '{"model":"allowed","messages":[],"n":64,"max_tokens":10000}',
  );

  await response.body?.cancel();
  expect(forwarded).toEqual({ model: "allowed", messages: [], max_tokens: 100 });
});

it("calls the gateway with the server's key and none of the browser's credentials", async () => {
  vi.stubEnv("ASTRONAUT_CMS_AI_API_KEY", "server-key");

  let call: { url: string; headers: Headers } | undefined;

  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    call = { url, headers: new Headers(init.headers) };

    return Promise.resolve(new Response("answer"));
  });

  const response = await relay(
    new Request("https://site.example.com/ai/chat/completions", {
      method: "POST",
      body: '{"model":"allowed"}',
      headers: { authorization: "Bearer browser", cookie: "session=browser" },
    }),
    "credentials-test",
  );

  await response.body?.cancel();
  expect(call?.url).toBe("https://gateway.example.com/v1/chat/completions");
  expect(call?.headers.get("authorization")).toBe("Bearer server-key");
  expect(call?.headers.get("cookie")).toBeNull();
});

it("refuses a model outside the allow-list before calling the gateway", async () => {
  const gateway = vi.fn();

  vi.stubGlobal("fetch", gateway);

  await expect(send("model-test", '{"model":"other"}')).rejects.toMatchObject({
    code: "invalid",
    message: "Model not allowed: other",
  });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [413, "tooLarge"],
  [429, "rateLimited"],
  [400, "invalid"],
  [503, "upstream"],
])("maps a gateway HTTP %i to %s", async (status, code) => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status })));
  vi.spyOn(console, "error").mockImplementationOnce(() => {});

  await expect(send(`status-${status}-test`)).rejects.toMatchObject({ code });
});

it("maps an exceeded context window to tooLarge", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response('{"error":{"code":"context_length_exceeded"}}', { status: 400 })),
  );
  vi.spyOn(console, "error").mockImplementationOnce(() => {});

  await expect(send("context-test")).rejects.toMatchObject({ code: "tooLarge" });
});
it("passes on why the gateway refused, bounded and without the key", async () => {
  vi.stubEnv("ASTRONAUT_CMS_AI_API_KEY", "sk-secret");
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        { error: { message: `Bad key sk-secret:\n${"x".repeat(400)}` } },
        { status: 400 },
      ),
    ),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});

  const refusal = send("reason-test");

  await expect(refusal).rejects.toThrow(/HTTP 400\. It said: Bad key \*\*\*: x{287}$/);
});
