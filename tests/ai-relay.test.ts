import { afterEach, expect, it, vi } from "vitest";
import { relay, relayLimiter } from "@/ai/handler";
import type { AiServerConfig } from "@/integration/types";

const ai: AiServerConfig = {
  gateway: { type: "custom", baseUrl: "https://gateway.example.com/v1" },
  maxSteps: 4,
  limits: { maxRequestBytes: 1024, maxOutputTokens: 100 },
};

const limiter = relayLimiter(ai);

const send = (caller: string, body = '{"model":"allowed"}'): Promise<Response> =>
  relay({
    request: new Request("https://site.example.com/ai/chat/completions", { method: "POST", body }),
    ai,
    models: ["allowed"],
    limiter,
    caller,
  });

afterEach(() => vi.unstubAllGlobals());

it("rejects a JSON null body and releases its slot without the body being read", async () => {
  for (let i = 0; i < 5; i++) {
    await expect(send("null-body-test", "null")).rejects.toMatchObject({ status: 400 });
  }
});

it("releases a streaming slot when the response body is cancelled", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(new ReadableStream({ start() {} }))));
  const responses = await Promise.all(
    Array.from({ length: 4 }, () => send("cancelled-stream-test")),
  );

  await responses[0]?.body?.cancel();

  const next = await send("cancelled-stream-test");

  expect(next.status).toBe(200);
  await Promise.all(responses.slice(1).map(async (response) => response.body?.cancel()));
  await next.body?.cancel();
});

it("preserves streamed bytes and releases the slot after completion", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("answer")));

  for (let i = 0; i < 5; i++) {
    const response = await send("completed-stream-test");

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("answer");
  }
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
