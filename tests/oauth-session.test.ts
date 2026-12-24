import { afterEach, expect, it, vi } from "vitest";
import { handle } from "@/server/handler";
import { GITHUB_CLIENT_SECRET_ENV } from "@/shared/auth";

vi.mock("astro:env/server", { spy: true });

vi.mock("virtual:astronaut-cms/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("virtual:astronaut-cms/server")>();

  return {
    ...original,
    server: {
      ...original.server,
      adminOrigin: "https://admin.example",
      storage: {
        type: "github",
        owner: "owner",
        repo: "site",
        branch: "main",
        clientId: "client",
      },
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const cookieOf = (response: Response, maxAge?: string) =>
  response.headers
    .getSetCookie()
    .find((cookie) => !maxAge || cookie.includes(maxAge))
    ?.split(";")[0];

it("uses the public callback, honors sign-out and ends a renewed session after its lifetime", async () => {
  // Frozen, so the session's remaining lifetime is the full Max-Age rather than a millisecond short of it.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const revoke = vi.fn(() => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit): Promise<Response> => {
    switch (new URL(input).pathname) {
      case "/login/oauth/access_token":
        expect(init.body instanceof URLSearchParams && init.body.get("redirect_uri")).toBe(
          "https://admin.example/cms/api/callback",
        );
        return Response.json({ access_token: "ghu_mock_token" });
      case "/user":
        return Response.json({ id: 21, login: "alice" });
      case "/repos/owner/site":
        return Response.json({ permissions: { push: true } });
      case "/user/installations":
        return Response.json({ total_count: 1, installations: [] });
      case "/applications/client/token":
        return revoke();
      default:
        throw new Error("Unexpected provider call.");
    }
  });
  // Plain http, as a TLS-terminating proxy hands the request on.
  const start = await handle(new Request("http://admin.example/cms/api/login"));
  const authorize = new URL(start.headers.get("location") ?? "");
  const destination = authorize.searchParams.get("redirect_uri");
  expect(destination).toBe("https://admin.example/cms/api/callback");
  expect(start.headers.getSetCookie()[0]).toContain("Secure");

  const callback = new URL(destination ?? "");
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  const signedIn = await handle(
    new Request(callback, { headers: { cookie: cookieOf(start) ?? "" } }),
  );
  const cookie = cookieOf(signedIn, "Max-Age=2592000") ?? "";
  expect(cookie).toMatch(/^astronaut_cms_session=/);

  const page = "https://admin.example/cms/api/pages/echo";
  const allowed = await handle(new Request(page, { headers: { cookie } }));
  expect(allowed.status).toBe(200);

  const logout = await handle(
    new Request("https://admin.example/cms/api/logout", {
      method: "POST",
      headers: { cookie, origin: "https://admin.example" },
    }),
  );
  expect(revoke).toHaveBeenCalledOnce();
  const signedOut = cookieOf(logout, "Max-Age=2592000");
  expect(signedOut).toBe("astronaut_cms_signed_out=1");
  expect(logout.headers.get("clear-site-data")).toBe('"cache"');
  const after = await handle(new Request(page, { headers: { cookie: `${cookie}; ${signedOut}` } }));
  expect(after.status).toBe(401);

  // A renewal carries the sign-in time on, so even a session in use ends 30 days after it.
  const DAY_MS = 86_400_000;
  const signInTime = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: signInTime + 20 * DAY_MS });
  const renewal = await handle(new Request(page, { headers: { cookie } }));
  const renewed = cookieOf(renewal) ?? "";
  expect(renewed).toMatch(/^astronaut_cms_session=/);
  expect(renewed).not.toBe(cookie);
  vi.setSystemTime(signInTime + 31 * DAY_MS);
  const expired = await handle(new Request(page, { headers: { cookie: renewed } }));
  expect(expired.status).toBe(401);
});
