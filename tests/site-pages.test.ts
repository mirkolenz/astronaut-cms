import { expect, it } from "vitest";
import { handle } from "@/server/handler";
import { ANSWER_HEADER, ANSWERED, API_PAGES, SIGNED_OUT } from "@/shared/auth";

const request = (path: string, init?: RequestInit) =>
  handle(new Request(`http://localhost/cms${API_PAGES}/${path}`, init));

it("hands a page's handler its decoded path and the editor", async () => {
  const response = await request("echo/orders/a%20b");

  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.has("cdn-cache-control")).toBe(false);
  expect(response.headers.get(ANSWER_HEADER)).toBe(ANSWERED);
  expect(await response.json()).toEqual({
    method: "GET",
    segments: ["orders", "a b"],
    login: "local",
  });
});

it("refuses an unknown page, a path that decodes past its segment, and a cross-origin request", async () => {
  expect((await request("missing")).status).toBe(404);
  expect((await request("echo/a%2Fb")).status).toBe(400);
  expect((await request("echo/a%00")).status).toBe(400);
  const write = await request("echo", { method: "POST", headers: { origin: "https://evil.test" } });
  const read = await request("echo", { headers: { "sec-fetch-site": "cross-site" } });

  expect(write.status).toBe(403);
  expect(read.status).toBe(403);
});

// Anything but a loopback name may have been rebound to this machine by a page
// the developer has open.
it("grants the local session on loopback alone", async () => {
  const rebound = await handle(new Request(`http://evil.test/cms${API_PAGES}/echo`));

  // Marked as the CMS's own refusal, which the admin answers by signing in again.
  expect(rebound.status).toBe(401);
  expect(rebound.headers.get(ANSWER_HEADER)).toBe(SIGNED_OUT);
  expect(rebound.headers.get("x-content-type-options")).toBe("nosniff");
});
