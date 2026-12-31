import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose/jwt/sign";
import { exportJWK } from "jose/key/export";
import { generateKeyPair } from "jose/key/generate/keypair";
import { resolveServerConfig } from "@/integration/resolve-config";
import { cmsConfigSchema } from "@/integration/config-schema";

const ASTRO: Parameters<typeof resolveServerConfig>[2] = {
  base: "/",
  trailingSlash: "ignore",
  site: "https://site.test",
};

const ACCESS = vi.hoisted(() => ({
  header: "cf-access-jwt-assertion",
  jwksUrl: "https://acme.cloudflareaccess.com/cdn-cgi/access/certs",
  issuer: "https://acme.cloudflareaccess.com",
  audience: "aud-tag",
}));

vi.mock("virtual:astronaut-cms/server", async (importOriginal) => {
  const fixture = await importOriginal<typeof import("@tests/fixtures/server")>();

  return {
    ...fixture,
    server: { ...fixture.server, access: ACCESS, adminOrigin: "https://site.test" },
  };
});

const { ProxyIdentity } = await import("@/server/access-proxy");
const { openShell } = await import("@/server/endpoint");

const [proxyKey, strangerKey] = await Promise.all([
  generateKeyPair("ES256"),
  generateKeyPair("ES256"),
]);
const jwks = { keys: [{ ...(await exportJWK(proxyKey.publicKey)), kid: "k", alg: "ES256" }] };

const token = (claims: { aud?: string; noExpiry?: boolean }, key = proxyKey.privateKey) => {
  const jwt = new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: "k" })
    .setIssuer(ACCESS.issuer)
    .setAudience(claims.aud ?? ACCESS.audience)
    .setSubject("alice-id");

  if (!claims.noExpiry) jwt.setExpirationTime("1h");

  return jwt.sign(key);
};

const request = (url: string, assertion?: string) =>
  new Request(url, {
    headers: assertion ? { [ACCESS.header]: assertion } : {},
  });

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json(jwks));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("access proxy", () => {
  it("checks the host and proxy before rendering an admin page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = "https://site.test/cms/";
    const assertion = await token({});

    await expect(openShell(request(url, assertion))).resolves.toHaveProperty("root", "/cms");

    for (const [page, reason, message] of [
      [request(url), "accessProxy", "Access proxy verification failed."],
      [request("https://preview.test/cms/", assertion), "adminHost", "Unexpected admin host."],
    ] as const) {
      const denied = await openShell(page);

      expect.assert(denied instanceof Response);
      expect(denied.status).toBe(403);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
      expect(await denied.text()).toContain(message);
      expect(warn).toHaveBeenLastCalledWith({
        source: "astronaut-cms",
        event: "forbidden",
        reason,
      });
    }
  });

  it("names who the proxy signed in, and refuses anything it did not sign for this app", async () => {
    const check = (assertion?: string) =>
      ProxyIdentity.verify(request("https://site.test/cms/api/rpc", assertion));

    await expect(check(await token({}))).resolves.toMatchObject({ subject: "alice-id" });

    for (const assertion of [
      undefined,
      await token({ noExpiry: true }),
      await token({ aud: "other" }),
      await token({}, strangerKey.privateKey),
    ]) {
      await expect(check(assertion)).rejects.toMatchObject({ code: "forbidden" });
    }
  });

  it("is checked by a build and never by astro dev", () => {
    const config = cmsConfigSchema.parse({
      access: { type: "cloudflare", teamDomain: "acme.cloudflareaccess.com", audience: "aud-tag" },
    });

    expect(resolveServerConfig(config, "/", ASTRO, false).access).toEqual(ACCESS);
    expect(resolveServerConfig(config, "/", ASTRO, true).access).toBeNull();
  });
});
