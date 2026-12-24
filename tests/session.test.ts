import { describe, expect, it } from "vitest";
import {
  cmsCookie,
  isSameOrigin,
  needsRefresh,
  issue,
  verify,
  loginSchema,
  sessionSchema,
  type Session,
} from "@/server/session";
import { readCookie } from "@/shared/http";
import { isLoopback } from "@/shared/url";

// The session cookie is now the only thing standing between a visitor and the
// repository, so these pin the three properties it has to have: it cannot be
// read, it cannot be forged, and it cannot be used by another site.

const session: Session = {
  id: 21,
  token: "ghu_secret",
  login: "alice",
  expiresAt: Date.now() + 3_600_000,
  signedInAt: Date.now(),
};

const SECRET = "a-long-deployment-secret";
const HOUR_MS = 3_600_000;

describe("sealed session", () => {
  it("round-trips through the cookie value", async () => {
    const token = await issue("session", session, SECRET, HOUR_MS);

    expect(token).not.toContain("ghu_secret");
    await expect(verify("session", token, SECRET, sessionSchema)).resolves.toMatchObject(session);
  });

  // Tampered, truncated, and issued-under-a-rotated-secret all have to read the
  // same way: nothing there. Anything else is a way to probe the key.
  it("refuses a token it did not issue", async () => {
    const first = "first-secret";
    const token = await issue("session", session, first, HOUR_MS);

    await expect(verify("session", token, "second-secret", sessionSchema)).resolves.toBeNull();
    await expect(verify("session", `${token}x`, first, sessionSchema)).resolves.toBeNull();
    await expect(verify("session", "not-a-cookie", first, sessionSchema)).resolves.toBeNull();
  });

  // Every kind of token the CMS issues shares one key, so without the audience a
  // session would verify as a sign-in cookie, and, once MCP lands, an
  // authorization code as an access token.
  it("refuses a token issued for another purpose", async () => {
    const login = await issue("oauth-login", { verifier: "abc" }, SECRET, HOUR_MS);

    await expect(verify("session", login, SECRET, loginSchema)).resolves.toBeNull();
    await expect(verify("oauth-login", login, SECRET, loginSchema)).resolves.toEqual({
      verifier: "abc",
    });
  });

  // The cookie's Max-Age is the browser's to honour; this is the server's own
  // ceiling, so a copied value stops working whatever the browser was told.
  it("refuses a token past its expiry", async () => {
    const expired = await issue("session", session, SECRET, -HOUR_MS);

    await expect(verify("session", expired, SECRET, sessionSchema)).resolves.toBeNull();
  });

  // The key is derived from the secret alone, so every instance of a deployment
  // reaches the same one and a cookie survives a cold start. Issuing
  // under a different secret in between evicts the derivation cache, which is
  // what makes this a test of the derivation rather than of the cache.
  it("derives the same key wherever it runs", async () => {
    const token = await issue("session", session, "deployment-secret", HOUR_MS);

    await issue("session", session, "some-other-secret", HOUR_MS);

    await expect(
      verify("session", token, "deployment-secret", sessionSchema),
    ).resolves.toMatchObject(session);
  });

  it("renews a token before it lapses, not after", () => {
    expect(needsRefresh({ ...session, expiresAt: Date.now() + 3_600_000 })).toBe(false);
    expect(needsRefresh({ ...session, expiresAt: Date.now() + 1_000 })).toBe(true);
    expect(needsRefresh({ ...session, expiresAt: undefined })).toBe(false);
  });
});

describe("loopback", () => {
  it("covers localhost and its subdomains, never a lookalike", () => {
    const loopback = (url: string) => isLoopback(new URL(url));

    expect(loopback("http://localhost:4321/")).toBe(true);
    expect(loopback("http://[::1]:4321/")).toBe(true);
    expect(loopback("http://admin.localhost:4321/")).toBe(true);
    expect(loopback("http://localhost.example.com/")).toBe(false);
    expect(loopback("http://evillocalhost/")).toBe(false);
  });
});

describe("cookie scope", () => {
  it("is HttpOnly with the given SameSite, and Secure everywhere but loopback", () => {
    // Plain http, as a TLS-terminating proxy may forward it.
    const attributes = cmsCookie({
      name: "s",
      url: new URL("http://x.test/cms/api/rpc"),
      path: "/cms/api",
      value: "v",
      maxAgeMs: HOUR_MS,
      sameSite: "Strict",
    });

    expect(attributes).toContain("Path=/cms/api");
    expect(attributes).toContain("HttpOnly");
    expect(attributes).toContain("SameSite=Strict");
    expect(attributes).toContain("Secure");
    // Some browsers drop a Secure cookie on a plain-http dev server.
    expect(
      cmsCookie({
        name: "s",
        url: new URL("http://localhost:4321/cms/api/rpc"),
        path: "/cms/api",
        value: "v",
        maxAgeMs: HOUR_MS,
        sameSite: "Strict",
      }),
    ).not.toContain("Secure");
  });

  it("expires the cookie when there is no value to set", () => {
    expect(
      cmsCookie({
        name: "s",
        url: new URL("https://x.test/docs/cms/api/logout"),
        path: "/docs/cms/api",
        maxAgeMs: HOUR_MS,
        sameSite: "Strict",
      }),
    ).toContain("Max-Age=0");
  });

  it("reads one cookie out of many", () => {
    const request = new Request("https://x.test/", {
      headers: { cookie: "other=1; astronaut_cms_session=abc.def; another=2" },
    });

    const cookies = request.headers.get("cookie");

    expect(readCookie(cookies, "astronaut_cms_session")).toBe("abc.def");
    expect(readCookie(cookies, "absent")).toBeUndefined();
  });
});

// Cookie auth is ambient: the browser attaches it to any request to this origin,
// whoever caused it. This is the check that a third-party page did not.
describe("same-origin gate", () => {
  const url = new URL("https://x.test/cms/api/rpc");
  const withHeaders = (headers: Record<string, string>, method = "POST") =>
    isSameOrigin(new Request(url, { method, headers }), url);

  it("accepts the admin's own request", () => {
    expect(withHeaders({ "sec-fetch-site": "same-origin" })).toBe(true);
    expect(withHeaders({ origin: "https://x.test" })).toBe(true);
  });

  it("refuses one another site caused", () => {
    expect(withHeaders({})).toBe(false);
    expect(withHeaders({ "sec-fetch-site": "cross-site" })).toBe(false);
    expect(withHeaders({ origin: "https://evil.test" })).toBe(false);
    expect(withHeaders({ origin: "https://evil.test", "sec-fetch-site": "same-origin" })).toBe(
      false,
    );
    // A direct navigation is never a mutating CMS request.
    expect(withHeaders({ "sec-fetch-site": "none" })).toBe(false);
    // The sign-in cookie's `SameSite=Lax` sends it with a cross-site navigation, so a read is held to it too.
    expect(withHeaders({ "sec-fetch-site": "cross-site" }, "GET")).toBe(false);
    expect(withHeaders({ "sec-fetch-site": "same-site" }, "GET")).toBe(false);
  });

  it("accepts a typed URL or a bookmark, which only reads", () => {
    expect(withHeaders({ "sec-fetch-site": "none" }, "GET")).toBe(true);
  });
});
