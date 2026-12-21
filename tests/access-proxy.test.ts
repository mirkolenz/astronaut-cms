import { afterEach, describe, expect, it, vi } from "vitest";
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

  return { ...fixture, server: { ...fixture.server, access: ACCESS } };
});

const { proxySubject } = await import("@/server/access-proxy");

const proxyKey = await generateKeyPair("ES256");
const strangerKey = await generateKeyPair("ES256");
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

const request = (assertion?: string) =>
  new Request("https://site.test/cms/api/rpc", {
    headers: assertion ? { [ACCESS.header]: assertion } : {},
  });

afterEach(() => vi.unstubAllGlobals());

describe("access proxy", () => {
  it("names who the proxy signed in, and refuses anything it did not sign for this app", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(jwks)));

    await expect(proxySubject(request(await token({})))).resolves.toBe("alice-id");
    // Around the proxy, a token for another of its applications, and a forged one.
    await expect(proxySubject(request())).rejects.toMatchObject({ code: "forbidden" });
    await expect(proxySubject(request(await token({ noExpiry: true })))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(proxySubject(request(await token({ aud: "other" })))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      proxySubject(request(await token({}, strangerKey.privateKey))),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("is checked by a build and never by astro dev", () => {
    const config = cmsConfigSchema.parse({
      access: { type: "cloudflare", teamDomain: "acme.cloudflareaccess.com", audience: "aud-tag" },
    });

    expect(resolveServerConfig(config, "/", ASTRO, false).access).toEqual(ACCESS);
    expect(resolveServerConfig(config, "/", ASTRO, true).access).toBeNull();
  });
});
