import { describe, expect, it, vi } from "vitest";
import {
  createCookies,
  isSameOrigin,
  needsRefresh,
  type Session,
  type SessionKey,
} from "@/server/session";
import { SealingKey } from "@/server/seal";
import { readCookie } from "@/shared/http";
import { isLoopback } from "@/shared/url";

const HOUR_MS = 3_600_000;
const session: Session = {
  id: 21,
  token: "ghu_secret",
  login: "alice",
  expiresAt: Date.now() + HOUR_MS,
  signedInAt: Date.now(),
};

const url = new URL("https://x.test/api/rpc");
const key: SessionKey = new SealingKey("a-long-deployment-secret");
const settings = { maxAgeMs: HOUR_MS, accessCheckMs: 0 };
const cookies = createCookies(settings);

function requestWith(header: string): Request {
  return new Request(url, { headers: { cookie: header.slice(0, header.indexOf(";")) } });
}

async function tokenFor(claims = session): Promise<string> {
  const request = requestWith(await cookies.session.issue(url, key, claims));
  const token = cookies.session.read(request);

  expect.assert(token);

  return token;
}

it("takes no cookie whose name only looks like the one it asks for", () => {
  const space = String.fromCodePoint(0x2000);

  expect(readCookie("a=1; __Host-b=2=3", "__Host-b")).toBe("2=3");
  expect(readCookie(`${space}__Host-b=planted; __Host-b=own`, "__Host-b")).toBe("own");
});

describe("sealed session", () => {
  it("round-trips through the cookie value", async () => {
    const token = await tokenFor();

    expect(token).not.toContain("ghu_secret");
    await expect(cookies.session.verify(key, token)).resolves.toMatchObject(session);
  });

  it("refuses tampered cookies and cookies from another deployment", async () => {
    const token = await tokenFor();
    const other: SessionKey = new SealingKey("second-secret");

    await expect(cookies.session.verify(other, token)).resolves.toBeNull();
    await expect(cookies.session.verify(key, `${token}x`)).resolves.toBeNull();
    await expect(cookies.session.verify(key, "not-a-cookie")).resolves.toBeNull();
  });

  it("refuses a token issued for another purpose", async () => {
    // Both schemas accept these claims, so only the key and the audience distinguish them.
    expect(key.for("session")).not.toEqual(key.for("oauth-login"));

    const login = await cookies.login.issue(url, key, { ...session, verifier: "abc" });
    const token = cookies.login.read(requestWith(login));

    expect.assert(token);
    await expect(cookies.session.verify(key, token)).resolves.toBeNull();
    await expect(cookies.login.verify(key, token)).resolves.toEqual({ verifier: "abc" });
  });

  it("refuses a copied token past its original expiry even if the limit increases", async () => {
    const token = await tokenFor({ ...session, signedInAt: Date.now() - HOUR_MS });
    const longer = createCookies({ ...settings, maxAgeMs: 2 * HOUR_MS });

    await expect(longer.session.verify(key, token)).resolves.toBeNull();
  });

  it("applies a shorter limit from sign-in even to a freshly renewed cookie", async () => {
    const token = await tokenFor({ ...session, signedInAt: Date.now() - HOUR_MS / 2 });
    const shorter = createCookies({ ...settings, maxAgeMs: HOUR_MS / 2 });

    await expect(cookies.session.verify(key, token)).resolves.toBeTruthy();
    await expect(shorter.session.verify(key, token)).resolves.toBeNull();
  });

  it("ends a session nobody used for two weeks, and keeps one in use", async () => {
    const DAY_MS = 24 * HOUR_MS;
    const monthly = createCookies({ ...settings, maxAgeMs: 30 * DAY_MS });
    const issue = async () =>
      monthly.session.read(requestWith(await monthly.session.issue(url, key, session))) ?? "";

    try {
      const unused = await issue();

      vi.useFakeTimers({ now: Date.now() + 10 * DAY_MS, toFake: ["Date"] });

      const renewed = await issue();

      vi.setSystemTime(Date.now() + 5 * DAY_MS);
      await expect(monthly.session.verify(key, unused)).resolves.toBeNull();
      await expect(monthly.session.verify(key, renewed)).resolves.toMatchObject(session);
    } finally {
      vi.useRealTimers();
    }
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
  it("sends only the login cookie on the provider redirect", () => {
    const proxy = new URL("http://x.test/api/rpc");
    const local = new URL("http://localhost:4321/api/rpc");

    for (const cookie of Object.values(cookies)) {
      const header = cookie.clear(proxy);
      const lax = cookie === cookies.login;

      expect(header).toMatch(/^__Host-Http-astronaut_cms_\w+=; Path=\/;/);
      expect(header).not.toContain("Domain");
      expect(header).toContain("HttpOnly");
      expect(header).toContain(lax ? "SameSite=Lax" : "SameSite=Strict");
      expect(header).toContain("Secure");
      expect(header).toContain("Max-Age=0");
      // Browsers refuse the prefix without `Secure`.
      expect(cookie.clear(local)).toMatch(/^astronaut_cms_/);
      expect(cookie.clear(local)).not.toContain("Secure");
    }
  });

  it("reads one cookie out of many", () => {
    const request = new Request(url, {
      headers: { cookie: "other=1; __Host-Http-astronaut_cms_session=abc.def; another=2" },
    });

    expect(cookies.session.read(request)).toBe("abc.def");
    expect(cookies.login.read(request)).toBeUndefined();
  });
});

// Cookie auth is ambient: the browser attaches it to any request to this origin,
// whoever caused it. This is the check that a third-party page did not.
describe("same-origin gate", () => {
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
