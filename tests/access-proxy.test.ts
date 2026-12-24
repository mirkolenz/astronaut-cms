import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose/jwt/sign";
import { exportJWK } from "jose/key/export";
import { generateKeyPair } from "jose/key/generate/keypair";
import { resolveServerConfig } from "@/integration/resolve-config";
import { cmsConfigSchema } from "@/integration/config-schema";

const ASTRO: Parameters<typeof resolveServerConfig>[2] = {
  base: "/",
  trailingSlash: "ignore",
  site: undefined,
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

const { adminRequest } = await import("@/server/access-proxy");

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
  it("names who the proxy signed in, and refuses anything it did not sign for this app", async () => {
    const check = (assertion?: string) =>
      adminRequest(request("https://site.test/cms/api/rpc", assertion));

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
