import { expect, it } from "vitest";
import { handle } from "@/server/handler";
import { API_PAGES } from "@/shared/auth";

const request = (path: string, init?: RequestInit) =>
  handle(new Request(`https://cms.test/cms${API_PAGES}/${path}`, init));

it("hands a page's handler its decoded path and the editor", async () => {
  const response = await request("echo/orders/a%20b");

  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    method: "GET",
    segments: ["orders", "a b"],
    login: "local",
  });
});

it("refuses an unknown page and a cross-origin write", async () => {
  expect((await request("missing")).status).toBe(404);
  const write = await request("echo", { method: "POST", headers: { origin: "https://evil.test" } });

  expect(write.status).toBe(403);
});
