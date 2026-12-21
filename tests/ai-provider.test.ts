import { expect, it, vi } from "vitest";

vi.stubGlobal("window", { location: { origin: "https://site.test" } });

it.each([
  ["always", "https://site.test/cms/api/ai/chat/completions/"],
  ["never", "https://site.test/cms/api/ai/chat/completions"],
])("sends the completion request to a URL that follows trailingSlash %s", async (policy, url) => {
  // The admin root is read once from the page, which says how the host treats a trailing slash.
  vi.resetModules();
  vi.stubGlobal("document", {
    getElementById: () => ({ dataset: { root: "/cms", trailingSlash: policy } }),
  });

  const sent = vi.fn((_input: RequestInfo | URL) => Promise.resolve(new Response("{}")));

  vi.stubGlobal("fetch", sent);

  const { relayFetch } = await import("@/client/lib/ai/provider");

  await relayFetch("https://site.test/cms/api/ai/chat/completions", { method: "POST" });

  expect(sent.mock.calls[0]?.[0]).toBe(url);
});
