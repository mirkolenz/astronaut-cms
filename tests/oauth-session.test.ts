import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSecret } from "astro:env/server";
import { GITHUB_CLIENT_SECRET_ENV, GITLAB_CLIENT_SECRET_ENV } from "@/shared/auth";
import { refreshSession, revokeToken, verifyAccess, type ProviderConfig } from "@/server/oauth";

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

beforeEach(async () => {
  // A fresh instance gives each test its own sign-in and security log limits.
  vi.resetModules();
  handle = (await import("@/server/handler")).handle;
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

const api = "https://admin.example/api";
const fromAdmin = { "sec-fetch-site": "same-origin" };

async function startLogin(url: string | URL, address?: string) {
  const start = await handle(new Request(url, { headers: fromAdmin }), address);
  const authorize = new URL(start.headers.get("location") ?? "");

  return { start, authorize, cookie: cookieOf(start) ?? "" };
}

it("refuses alternate hosts before issuing a login cookie or handling a callback", async () => {
  for (const path of ["login", "callback", "session"]) {
    const result = await handle(new Request(`https://admin.example:444/api/${path}`));

    expect(result.status).toBe(403);
    expect(result.headers.has("set-cookie")).toBe(false);
  }

  expect(getSecret).not.toHaveBeenCalled();
});

const github: ProviderConfig = {
  type: "github",
  clientId: "client",
  owner: "owner",
  repo: "site",
};
const gitlab: ProviderConfig = {
  type: "gitlab",
  clientId: "client",
  instanceUrl: "https://gitlab.com",
  project: "owner/site",
  scopes: [],
};

it.each([github, gitlab])("rejects malformed $type permissions", async (provider) => {
  vi.stubGlobal("fetch", async (input: string) => {
    const { pathname } = new URL(input);

    if (pathname.endsWith("/user")) return Response.json({ id: 21, login: "alice" });

    if (pathname.endsWith("/graphql")) {
      const currentUser = { id: "gid://gitlab/User/21", username: "alice" };
      const project = { maxAccessLevel: { integerValue: "40" } };

      return Response.json({ data: { currentUser, project } });
    }

    return Response.json({ id: 1, permissions: { push: "false" } });
  });

  await expect(verifyAccess(provider, "test")).rejects.toMatchObject({ status: 502 });
});

it("checks GitLab access in one request, refusing who may not write", async () => {
  const verify = async (integerValue: number) => {
    const fetch = vi.fn(async () =>
      Response.json({
        data: {
          currentUser: { id: "gid://gitlab/User/21", username: "alice" },
          project: { maxAccessLevel: { integerValue } },
        },
      }),
    );
    vi.stubGlobal("fetch", fetch);

    return verifyAccess(gitlab, "test").finally(() => expect(fetch).toHaveBeenCalledOnce());
  };

  await expect(verify(30)).resolves.toEqual({ id: 21, login: "alice" });
  await expect(verify(20)).rejects.toThrow("write access");
});

it("revokes what a renewal under way comes back with, or else the access token", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const { endSession, renewSession } = await import("@/server/authentication");

  const revokedFor = async (refreshToken: string, answer: object) => {
    const session = { id: 1, login: "alice", signedInAt: 0, token: "access", refreshToken };
    const fetch = vi.fn(async (input: string | URL, _init?: RequestInit) =>
      new URL(input).pathname === "/login/oauth/access_token"
        ? Response.json(answer)
        : new Response(null, { status: 204 }),
    );

    vi.stubGlobal("fetch", fetch);
    await Promise.all([renewSession(github, refreshToken, session), endSession(github, session)]);

    // Nor does a copy of the cookie get the renewed session any more.
    await expect(renewSession(github, refreshToken, session)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);

    return fetch.mock.lastCall?.[1]?.body;
  };

  await expect(revokedFor("valid", { access_token: "new", token_type: "bearer" })).resolves.toBe(
    '{"access_token":"new"}',
  );
  await expect(revokedFor("used", { error: "bad_refresh_token" })).resolves.toBe(
    '{"access_token":"access"}',
  );
});

it("revokes the refresh token at GitLab, which ignores an access token that lapsed", async () => {
  vi.stubEnv(GITLAB_CLIENT_SECRET_ENV, "test-secret");
  const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(null));
  vi.stubGlobal("fetch", fetch);

  await revokeToken(gitlab, { token: "access", refreshToken: "refresh" });

  const body = fetch.mock.lastCall?.[1]?.body;

  expect(body instanceof URLSearchParams && body.get("token")).toBe("refresh");
});

function stubProvider(revoke = () => new Response(null, { status: 204 })) {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit): Promise<Response> => {
    switch (new URL(input).pathname) {
      case "/login/oauth/access_token":
        expect(init.redirect).toBe("manual");
        expect(init.body instanceof URLSearchParams && init.body.get("redirect_uri")).toBe(
          "https://admin.example/api/callback",
        );
        return Response.json({ access_token: "ghu_mock_token", token_type: "bearer" });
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
    refreshSession(github, "refresh", { id: 21, login: "alice", signedInAt: Date.now() }),
  ).rejects.toMatchObject({ status: 307 });
  expect(fetch).toHaveBeenCalledOnce();
});

it("ends a session only for a refusal by the provider, not for an answer it cannot read", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");

  const refresh = (answer: Response) => {
    vi.stubGlobal("fetch", async () => answer);

    return refreshSession(github, "refresh", { id: 21, login: "alice", signedInAt: Date.now() });
  };

  // GitHub refuses with a status of 200.
  await expect(refresh(Response.json({ error: "bad_refresh_token" }))).resolves.toBeNull();
  await expect(refresh(Response.json({ error: "invalid_grant" }, { status: 400 }))).resolves.toBe(
    null,
  );

  // Neither says anything about the refresh token, the first being a client secret changed at the provider.
  for (const answer of [
    Response.json({ error: "incorrect_client_credentials" }),
    new Response("<html>", { status: 403 }),
    Response.json({ access_token: "a", token_type: "dpop" }),
  ]) {
    await expect(refresh(answer)).rejects.toMatchObject({ code: "upstream" });
  }
});

it("starts no sign-in for a prefetched or embedded page", async () => {
  for (const [name, value] of [
    ["sec-purpose", "prefetch;prerender"],
    ["sec-fetch-dest", "image"],
  ] as const) {
    const request = new Request(`${api}/login`, { headers: { ...fromAdmin, [name]: value } });
    const response = await handle(request);

    expect(response.status).toBe(403);
    expect(response.headers.has("set-cookie")).toBe(false);
  }

  expect(getSecret).not.toHaveBeenCalled();
});

it("opens the admin instead of signing in on a direct visit to the login URL", async () => {
  const request = new Request(`${api}/login`, { headers: { "sec-fetch-site": "none" } });
  const response = await handle(request);

  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/");
  expect(response.headers.has("set-cookie")).toBe(false);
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
    headers: {
      origin: "https://other.example",
      cookie: "__Host-Http-astronaut_cms_session=private",
    },
  });

  expect((await handle(request)).status).toBe(403);
  expect(console.warn).toHaveBeenLastCalledWith({ source: "astronaut-cms", event: "forbidden" });
  expect(fetch).not.toHaveBeenCalled();
});

it("answers anonymous visits and sign-outs without a provider request", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const session = await handle(new Request(`${api}/session`));
  const callback = await handle(new Request(`${api}/callback?code=invalid`), "192.0.2.1");
  const logout = await handle(new Request(`${api}/logout`, { method: "POST", headers: fromAdmin }));

  expect(await session.json()).toEqual({ editor: null });
  expect(callback.headers.has("set-cookie")).toBe(false);
  expect(logout.status).toBe(200);
  expect(logout.headers.get("clear-site-data")).toBe('"cache"');
  expect(session.headers.has("set-cookie")).toBe(false);
  expect(cookieOf(logout, "Max-Age=0")).toBe("__Host-Http-astronaut_cms_session=");
  expect(cookieOf(logout, "Max-Age=2592000")).toBe("__Host-Http-astronaut_cms_signed_out=1");
  expect(getSecret).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("names missing provider settings in the server log only", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, undefined);
  const headers = { cookie: "__Host-Http-astronaut_cms_session=x" };
  const session = await handle(new Request(`${api}/session`, { headers }));

  expect(await session.json()).toEqual({
    editor: null,
    error: "misconfigured",
  });

  const login = await handle(new Request(`${api}/login`, { headers: fromAdmin }));

  expect(login.headers.get("location")).toBe("/?error=failed");
  expect(console.warn).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "failed",
      cause: expect.objectContaining({
        message: expect.stringContaining(GITHUB_CLIENT_SECRET_ENV),
      }),
    }),
  );
});

it("ignores oversized cookies and malformed callbacks before reading the secret", async () => {
  const value = "a".repeat(4097);
  const cookie = `__Host-Http-astronaut_cms_session=${value}; __Host-Http-astronaut_cms_login=${value}`;
  const session = await handle(new Request(`${api}/session`, { headers: { cookie } }));

  expect(await session.json()).toEqual({ editor: null });

  const state = "a".repeat(43);
  const callback = async (query: string, login = "short") => {
    const response = await handle(
      new Request(`${api}/callback?${query}`, {
        headers: { cookie: `__Host-Http-astronaut_cms_login=${login}` },
      }),
      "192.0.2.1",
    );

    expect(response.headers.get("location")).toBe("/?error=expired");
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
  login.searchParams.set("return", "/" + "é".repeat(400));
  const { start, authorize, cookie } = await startLogin(login, "192.0.2.2");
  const state = authorize.searchParams.get("state");

  expect(cookie.length).toBeLessThan(512);
  expect(start.headers.getSetCookie()).toHaveLength(1);
  expect(start.headers.getSetCookie()[0]).toContain("Max-Age=600");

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

    expect(response.headers.get("location")).toBe(`/?error=${reason}`);
    expect(cookieOf(response, "Max-Age=0")).toBe(
      reason === "denied" ? "__Host-Http-astronaut_cms_login=" : undefined,
    );
  }

  expect(fetch).not.toHaveBeenCalled();
});

it("keeps the newest sign-in usable and retries from the original page after cancellation", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const first = await startLogin(`${api}/login`);
  const latest = await startLogin(`${api}/login?return=/posts/%3Ffilter%3Ddraft`);
  const cancel = (authorize: URL) =>
    handle(
      new Request(
        `${api}/callback?state=${authorize.searchParams.get("state")}&error=access_denied`,
        {
          headers: { cookie: latest.cookie },
        },
      ),
    );

  const stale = await cancel(first.authorize);
  expect(stale.headers.has("set-cookie")).toBe(false);
  expect(stale.headers.get("location")).toBe("/?error=expired");

  const current = await cancel(latest.authorize);
  expect(cookieOf(current, "Max-Age=0")).toBe("__Host-Http-astronaut_cms_login=");
  expect(current.headers.get("location")).toBe("/posts/?filter=draft&error=denied");
});

it("throttles before consuming a pending sign-in or redirecting", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const address = "192.0.2.3";
  const { authorize, cookie } = await startLogin(`${api}/login`, address);
  const state = authorize.searchParams.get("state");

  for (let i = 1; i < 20; i++) await startLogin(`${api}/login`, address);

  vi.setSystemTime(Date.now() + 18_000);

  for (const path of ["login", `callback?state=${state}&code=x`]) {
    const request = new Request(`${api}/${path}`, { headers: { ...fromAdmin, cookie } });
    const response = await handle(request, address);

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.text()).toContain('href="/"');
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
  const {
    start,
    authorize,
    cookie: login,
  } = await startLogin("http://admin.example/api/login?return=/posts/");
  const destination = authorize.searchParams.get("redirect_uri");
  expect(destination).toBe("https://admin.example/api/callback");
  expect(start.headers.getSetCookie()[0]).toContain("Secure");

  const callback = new URL(destination ?? "");
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  const signedIn = await handle(new Request(callback, { headers: { cookie: login } }));
  const cookie = cookieOf(signedIn, "Max-Age=1209600") ?? "";
  expect(signedIn.headers.get("location")).toBe("/posts/");
  expect(cookie).toMatch(/^__Host-Http-astronaut_cms_session=/);

  const session = await handle(new Request(`${api}/session`, { headers: { cookie } }));
  expect(session.headers.get("cache-control")).toBe("private, no-store");
  expect(await session.json()).toMatchObject({
    config: {
      components: { Figure: { label: "Figure" } },
      collections: { posts: { name: "posts" } },
    },
  });

  const page = "https://admin.example/api/pages/echo";
  // The unprefixed marker is one the site could have planted.
  const planted = `astronaut_cms_signed_out=1; ${cookie}`;
  const allowed = await handle(new Request(page, { headers: { cookie: planted } }));
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get("content-security-policy")).toBe("sandbox");

  const logout = await handle(
    new Request("https://admin.example/api/logout", {
      method: "POST",
      headers: { cookie, origin: "https://admin.example" },
    }),
  );
  expect(revoke).toHaveBeenCalledOnce();
  const signedOut = cookieOf(logout, "Max-Age=2592000");
  expect(signedOut).toBe("__Host-Http-astronaut_cms_signed_out=1");
  expect(logout.headers.get("clear-site-data")).toBe('"cache"');
  const after = await handle(new Request(page, { headers: { cookie: `${cookie}; ${signedOut}` } }));
  expect(after.status).toBe(401);
  const probe = await handle(
    new Request(`${api}/session`, { headers: { cookie: `${cookie}; ${signedOut}` } }),
  );
  expect(await probe.json()).toEqual({ editor: null });

  // A renewal carries the sign-in time on, so even a session in use ends 30 days after it.
  const DAY_MS = 86_400_000;
  const signInTime = Date.now();
  let renewed = cookie;
  vi.useFakeTimers({ toFake: ["Date"] });

  for (const day of [10, 20]) {
    vi.setSystemTime(signInTime + day * DAY_MS);
    const renewal = cookieOf(await handle(new Request(page, { headers: { cookie: renewed } })));
    expect(renewal).toMatch(/^__Host-Http-astronaut_cms_session=/);
    expect(renewal).not.toBe(renewed);
    renewed = renewal ?? "";
  }

  vi.setSystemTime(signInTime + 31 * DAY_MS);
  const expired = await handle(new Request(page, { headers: { cookie: renewed } }));
  expect(expired.status).toBe(401);
});

it("hands out a renewed session although its access check fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const used = new Set<string>();
  let down = false;
  vi.stubGlobal("fetch", async (input: string | URL, { body }: RequestInit) => {
    const { pathname } = new URL(input);

    if (pathname === "/login/oauth/access_token") {
      const spent = body instanceof URLSearchParams && body.get("refresh_token");

      if (spent && used.has(spent)) return Response.json({ error: "bad_refresh_token" });

      if (spent) used.add(spent);

      return Response.json({
        token_type: "bearer",
        access_token: `token${used.size}`,
        refresh_token: `refresh${used.size}`,
        expires_in: 28_800,
      });
    }

    if (down) return new Response(null, { status: 500 });

    return Response.json({
      id: 21,
      login: "alice",
      permissions: { push: true },
      total_count: 1,
      installations: [],
    });
  });
  const { authorize, cookie: login } = await startLogin(`${api}/login`);
  const callback = new URL(`${api}/callback?code=test-code`);
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  const signedIn = await handle(new Request(callback, { headers: { cookie: login } }));
  const probe = (cookie = "") =>
    handle(new Request(`${api}/session`, { headers: { ...fromAdmin, cookie } }));

  down = true;
  vi.setSystemTime(Date.now() + 86_400_000);
  const failed = await probe(cookieOf(signedIn, "Max-Age=1209600"));
  expect(failed.ok).toBe(false);

  // Past the minute the renewal answers for the used token.
  down = false;
  vi.setSystemTime(Date.now() + 120_000);
  expect(await (await probe(cookieOf(failed))).json()).toMatchObject({
    editor: { login: "alice" },
  });
});

it("bounds the code exchanges of all networks together", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");
  const fetch = vi.fn(async () => Response.json({ error: "bad_verification_code" }));
  vi.stubGlobal("fetch", fetch);
  const { authorize, cookie } = await startLogin(`${api}/login`, "192.0.2.4");
  const callback = `${api}/callback?state=${authorize.searchParams.get("state")}&code=x`;

  for (let i = 0; i < 120; i++) {
    await handle(new Request(callback, { headers: { cookie } }), `10.0.${i}.1`);
  }

  const refused = await handle(new Request(callback, { headers: { cookie } }), "10.0.120.1");

  expect(refused.status).toBe(429);
  expect(refused.headers.has("retry-after")).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(120);
});

it("uses one fallback budget when the adapter lacks an IP, ignoring forwarding headers", async () => {
  vi.stubEnv(GITHUB_CLIENT_SECRET_ENV, "test-secret");

  for (let i = 0; i < 21; i++) {
    const request = new Request(`${api}/login`, {
      headers: { ...fromAdmin, "x-forwarded-for": `192.0.2.${i}` },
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
