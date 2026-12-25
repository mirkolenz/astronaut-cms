import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSecret } from "astro:env/server";
import { server } from "virtual:astronaut-cms/server";
import { GITHUB_CLIENT_SECRET_ENV } from "@/shared/auth";
import { refreshSession, verifyAccess } from "@/server/oauth";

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

let handle: typeof import("@/server/handler").handle;

async function loadHandler() {
  vi.resetModules();
  handle = (await import("@/server/handler")).handle;
}

beforeEach(async () => {
  // A fresh instance gives each test its own sign-in and security log limits.
  await loadHandler();
  vi.mocked(getSecret).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const cookieOf = (response: Response, maxAge?: string) =>
  response.headers
    .getSetCookie()
    .find((cookie) => !maxAge || cookie.includes(maxAge))
    ?.split(";")[0];

const api = "https://admin.example/cms/api";

it("refuses alternate hosts before issuing a login cookie or handling a callback", async () => {
  for (const path of ["login", "callback", "session"]) {
    const result = await handle(new Request(`https://admin.example:444/cms/api/${path}`));

    expect(result.status).toBe(403);
    expect(result.headers.has("set-cookie")).toBe(false);
  }

  expect(getSecret).not.toHaveBeenCalled();
});

it.each(["github", "gitlab"] as const)("rejects malformed %s permissions", async (provider) => {
  vi.stubGlobal("fetch", async (url: URL) => {
    if (url.pathname.endsWith("/user")) {
      return Response.json({ id: 21, login: "alice", username: "alice" });
    }

    if (url.pathname.includes("/members/")) return Response.json({ access_level: "40" });

    return Response.json({ id: 1, permissions: { push: "false" } });
  });

  await expect(
    verifyAccess({ provider, clientId: "client", target: "owner/site", scopes: [] }, "test"),
  ).rejects.toMatchObject({ status: 502 });
});

function stubProvider(revoke = () => new Response(null, { status: 204 })) {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit): Promise<Response> => {
    switch (new URL(input).pathname) {
      case "/login/oauth/access_token":
        expect(init.redirect).toBe("manual");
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
        expect(init.redirect).toBe("manual");
        return revoke();
      default:
        throw new Error("Unexpected provider call.");
    }
  });
}

it("treats a token redirect as a provider failure without following it or revoking the session", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const fetch = vi.fn(async () => Response.redirect("https://other.example/", 307));
  vi.stubGlobal("fetch", fetch);

  await expect(
    refreshSession(
      { provider: "github", clientId: "client", target: "owner/site", scopes: [] },
      "refresh",
      { id: 21, login: "alice", signedInAt: Date.now() },
    ),
  ).rejects.toMatchObject({ status: 307 });
  expect(fetch).toHaveBeenCalledOnce();
});

it("ignores speculative and embedded sign-ins before touching cookies or provider credentials", async () => {
  for (const path of ["login", "callback"]) {
    for (const [name, value] of [
      ["sec-purpose", "prefetch;prerender"],
      ["purpose", "prefetch"],
      ["sec-fetch-dest", "iframe"],
      ["sec-fetch-mode", "cors"],
    ] as const) {
      const request = new Request(`${api}/${path}`, { headers: { [name]: value } });
      const response = await handle(request, "192.0.2.5");

      expect(response.status).toBe(403);
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.has("location")).toBe(false);
    }
  }

  expect(getSecret).not.toHaveBeenCalled();
});

it("requires a session before any privileged route reads input or contacts a provider", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const origin = new URL(api).origin;

  for (const [method, path] of [
    ["POST", "rpc"],
    ["POST", "ai/chat/completions"],
    ["PUT", "upload"],
    ["GET", "media/repo/file.png"],
    ["GET", "pages/echo"],
  ] as const) {
    const request = new Request(`${api}/${path}`, {
      method,
      headers: { origin },
      body: method === "GET" ? null : "unread",
    });

    expect((await handle(request)).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  }

  expect(console.warn).toHaveBeenCalledWith({ source: "astronaut-cms", event: "signedOut" });

  const request = new Request(`${api}/rpc`, {
    method: "POST",
    headers: { origin: "https://other.example", cookie: "astronaut_cms_session=private" },
  });

  expect((await handle(request)).status).toBe(403);
  expect(console.warn).toHaveBeenLastCalledWith({ source: "astronaut-cms", event: "forbidden" });
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps missing provider settings out of anonymous session responses", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, undefined);
  const headers = { cookie: "astronaut_cms_session=x" };
  const session = await handle(new Request(`${api}/session`, { headers }));

  expect(await session.json()).toEqual({
    loginUrl: "/cms/api/login",
    autoLogin: true,
    error: "Sign-in is unavailable.",
  });
});

it("ignores oversized cookies and malformed callbacks before reading the secret", async () => {
  const value = "a".repeat(4097);
  const cookie = `astronaut_cms_session=${value}; astronaut_cms_login=${value}`;
  const session = await handle(new Request(`${api}/session`, { headers: { cookie } }));

  expect(await session.json()).toEqual({ loginUrl: "/cms/api/login", autoLogin: true });

  const state = "a".repeat(43);
  const callback = async (query: string, login = "short") => {
    const response = await handle(
      new Request(`${api}/callback?${query}`, {
        headers: { cookie: `astronaut_cms_login=${login}` },
      }),
      "192.0.2.1",
    );

    expect(response.headers.get("location")).toBe("/cms/?error=expired");
  };

  await callback(`state=${state}&code=x`, value);
  await callback("state=short&code=x");
  await callback(`state=${state}&state=${state}&code=x`);
  await callback(`state=${state}&code=x&code=y`);
  await callback(`state=${state}&code=x&error=access_denied`);
  await callback(`state=${state}&code=`);
  expect(getSecret).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith({
    source: "astronaut-cms",
    event: "signInFailed",
    reason: "expired",
  });
});

it("checks provider cancellations against the login and keeps long links out of the cookie", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const login = new URL(`${api}/login`);
  login.searchParams.set("return", "/cms/" + "é".repeat(400));
  const start = await handle(new Request(login), "192.0.2.2");
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const cookie = cookieOf(start) ?? "";

  expect(cookie.length).toBeLessThan(512);

  for (const [challenge, reason] of [
    [state, "denied"],
    ["a".repeat(43), "expired"],
  ]) {
    const response = await handle(
      new Request(`${api}/callback?state=${challenge}&error=access_denied`, {
        headers: { cookie },
      }),
      "192.0.2.2",
    );

    expect(response.headers.get("location")).toBe(`/cms/?error=${reason}`);
  }

  expect(fetch).not.toHaveBeenCalled();
});

it("ends a throttled sign-in without a redirect and clears the login cookie", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const request = (path: string) => handle(new Request(`${api}/${path}`), "192.0.2.3");

  for (let i = 0; i < 20; i++) await request("callback");

  vi.setSystemTime(Date.now() + 18_000);

  for (const path of ["login", "callback"]) {
    const response = await request(path);

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(cookieOf(response, "Max-Age=0")).toBe("astronaut_cms_login=");
    expect(await response.text()).toContain('href="/cms/"');
  }

  expect(console.warn).toHaveBeenLastCalledWith({
    source: "astronaut-cms",
    event: "rateLimited",
    reason: "signIn",
  });
});

it("uses the public callback, honors sign-out and ends a renewed session after its lifetime", async () => {
  // Frozen, so the session's remaining lifetime is the full Max-Age rather than a millisecond short of it.
  vi.useFakeTimers({ toFake: ["Date"] });
  const revoke = vi.fn(() => new Response(null, { status: 204 }));
  stubProvider(revoke);
  // Plain http, as a TLS-terminating proxy hands the request on.
  const start = await handle(new Request("http://admin.example/cms/api/login?return=/cms/posts/"));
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
  expect(signedIn.headers.get("location")).toBe("/cms/posts/");
  expect(cookie).toMatch(/^astronaut_cms_session=/);

  const session = await handle(new Request(`${api}/session`, { headers: { cookie } }));
  expect(session.headers.get("cache-control")).toBe("private, no-store");
  expect(await session.json()).toMatchObject({
    config: {
      components: { Figure: { label: "Figure" } },
      collections: { posts: { name: "posts" } },
    },
  });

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
  const probe = await handle(
    new Request(`${api}/session`, { headers: { cookie: `${cookie}; ${signedOut}` } }),
  );
  expect(await probe.json()).toEqual({ loginUrl: "/cms/api/login", autoLogin: false });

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

async function loginCallback() {
  stubProvider();
  const start = await handle(new Request(`${api}/login`), "192.0.2.4");
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const login = cookieOf(start) ?? "";
  // Every call from a network of its own, as a botnet would.
  let network = 0;
  const callback = (cookie = "") =>
    handle(
      new Request(`${api}/callback?state=${state}&code=x`, {
        headers: { cookie: `${login}; ${cookie}` },
      }),
      `10.0.${network++}.1`,
    );

  return { callback, login };
}

it("lets a known browser sign in while others exhaust the shared code exchanges", async () => {
  const { callback, login } = await loginCallback();
  const known = cookieOf(await callback(), "Max-Age=31536000") ?? "";
  expect(known).toMatch(/^astronaut_cms_known_browser=/);

  for (let i = 0; i < 120; i++) await callback();

  expect((await callback()).status).toBe(429);
  // Another kind of token does not pass for it.
  expect((await callback(login.replace("login", "known_browser"))).status).toBe(429);

  for (let i = 0; i < 5; i++) expect((await callback(known)).status).toBe(302);

  expect((await callback(known)).status).toBe(429);
});

it.each([0, 90])(
  "applies a new recognition lifetime of %i seconds to existing browsers",
  async (seconds) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { callback } = await loginCallback();
    const known = cookieOf(await callback(), "Max-Age=31536000");

    expect(known).toBeTruthy();

    const original = server.session.knownBrowserMaxAgeMs;

    try {
      server.session.knownBrowserMaxAgeMs = seconds * 1000;
      await loadHandler();
    } finally {
      server.session.knownBrowserMaxAgeMs = original;
    }

    const fresh = await callback();
    const marked = await callback(known);
    const mark = (response: Response) =>
      response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith("astronaut_cms_known_browser="));

    expect(Boolean(mark(fresh))).toBe(seconds > 0);
    expect(mark(marked)?.split("; ")).toContain(`Max-Age=${seconds}`);

    vi.setSystemTime(Date.now() + 91_000);

    for (let i = 0; i < 120; i++) await callback();

    expect((await callback(known)).status).toBe(429);
  },
);

it("uses one fallback budget when the adapter lacks an IP, ignoring forwarding headers", async () => {
  for (let i = 0; i < 21; i++) {
    const request = new Request(`${api}/callback`, {
      headers: { "x-forwarded-for": `192.0.2.${i}` },
    });
    const response = await handle(request, i % 2 ? "unknown" : undefined);

    expect(response.status).toBe(i < 20 ? 302 : 429);
  }

  const warnings = vi
    .mocked(console.warn)
    .mock.calls.filter(([entry]) => entry.event === "invalidClientAddress");

  expect(warnings).toHaveLength(5);
  expect(warnings[0]).toEqual([{ source: "astronaut-cms", event: "invalidClientAddress" }]);
});
