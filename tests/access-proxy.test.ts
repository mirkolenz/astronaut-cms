import { afterEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose/jwt/sign";
import { exportJWK } from "jose/key/export";
import { generateKeyPair } from "jose/key/generate/keypair";
import { resolveServerConfig } from "@/integration/resolve-config";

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

const token = (claims: { aud?: string }, key = proxyKey.privateKey) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: "k" })
    .setIssuer(ACCESS.issuer)
    .setAudience(claims.aud ?? ACCESS.audience)
    .setSubject("alice-id")
    .setExpirationTime("1h")
    .sign(key);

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
    await expect(proxySubject(request())).rejects.toMatchObject({ status: 403 });
    await expect(proxySubject(request(await token({ aud: "other" })))).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      proxySubject(request(await token({}, strangerKey.privateKey))),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("is checked by a build and never by astro dev", () => {
    const config = {
      access: { type: "cloudflare", teamDomain: "acme.cloudflareaccess.com", audience: "aud-tag" },
    } as const;

    expect(resolveServerConfig(config, "/", null, "/", "ignore", false).access).toEqual(ACCESS);
    expect(resolveServerConfig(config, "/", null, "/", "ignore", true).access).toBeNull();
  });
});
