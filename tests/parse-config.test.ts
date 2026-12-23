import { expect, it } from "vitest";
import { cmsConfigSchema } from "@/integration/config-schema";
import { parseConfig } from "@/integration/parse-config";
import { resolveServerConfig, resolveServerStorage } from "@/integration/resolve-config";

const context = { rootDir: process.cwd(), site: undefined, dev: false, devStorage: false };
const ASTRO: Parameters<typeof resolveServerConfig>[2] = {
  base: "/",
  trailingSlash: "ignore",
  site: undefined,
};

// A key a release removed would otherwise do nothing, silently.
it("refuses a config key it does not know, naming it", () => {
  const repo = { directory: "src/assets", prune: true };

  expect(() => parseConfig({ media: { repo } }, context)).toThrow(
    /Unrecognized key: "prune"\n {2}→ at media\.repo/,
  );
  expect(() =>
    parseConfig({ media: { repo: { directory: "src/assets" } } }, context),
  ).not.toThrow();
});

it("rejects boolean admin modes", () => {
  for (const admin of [true, false]) {
    expect(cmsConfigSchema.safeParse({ admin }).success).toBe(false);
  }
});

it("defaults only integrated builds to site and lets either build pin the admin origin", () => {
  const astro = { ...ASTRO, site: "https://site.example/base/" };
  const origin = (config: Parameters<typeof parseConfig>[0], dev = false) =>
    resolveServerConfig(parseConfig(config, context), "/", astro, dev).adminOrigin;

  expect(origin({})).toBe("https://site.example");
  expect(origin({ admin: "standalone" })).toBeUndefined();
  expect(origin({ adminOrigin: "http://localhost:4321" })).toBe("http://localhost:4321");

  for (const admin of ["integrated", "standalone"] as const) {
    const config = { admin, adminOrigin: "https://CMS.example:8443/" };

    expect(origin(config)).toBe("https://cms.example:8443");
    expect(origin(config, true)).toBeUndefined();
  }
});

it("rejects insecure or non-origin admin URLs", () => {
  for (const adminOrigin of [
    "cms.example",
    "http://cms.example",
    "ftp://localhost",
    "https://user@cms.example",
    "https://cms.example/cms",
    "https://cms.example/?query",
    "https://cms.example/#hash",
  ]) {
    expect(() => parseConfig({ adminOrigin }, context)).toThrow(/adminOrigin/);
  }
});

it("accepts whole seconds or zero for browser recognition and defaults to one year", () => {
  const lifetime = (knownBrowserMaxAgeSeconds?: number) => {
    const config = parseConfig({ session: { knownBrowserMaxAgeSeconds } }, context);

    return resolveServerConfig(config, "/", ASTRO, false).session.knownBrowserMaxAgeMs;
  };

  expect(lifetime()).toBe(31_536_000_000);
  expect(lifetime(90)).toBe(90_000);
  expect(lifetime(0)).toBe(0);
  expect(() => lifetime(-1)).toThrow(/knownBrowserMaxAgeSeconds/);
  expect(() => lifetime(1.5)).toThrow(/knownBrowserMaxAgeSeconds/);
});

it("needs the client id only to serve the admin", () => {
  const config = parseConfig(
    { admin: "disabled", storage: { type: "gitlab", project: "acme/site" } },
    context,
  );

  expect(() => resolveServerStorage(config, process.cwd())).toThrow(/storage\.clientId/);
});

it("refuses production branch names reserved for drafts", () => {
  for (const branch of ["cms", "cms/alice"]) {
    expect(() =>
      parseConfig(
        {
          storage: { type: "gitlab", project: "acme/site", branch },
        },
        context,
      ),
    ).toThrow(/production branch/);
  }
});

it("needs the access values only where a build serves the admin", () => {
  const config = parseConfig({ access: { type: "cloudflare" } }, context);
  const serve = (dev: boolean) => resolveServerConfig(config, process.cwd(), ASTRO, dev);

  expect(() => serve(false)).toThrow(/access\.audience/);
  expect(() => serve(true)).not.toThrow();
  expect(() => parseConfig({ access: { type: "cloudflare", teamDomain: "" } }, context)).toThrow(
    /access\.teamDomain/,
  );
});

it("needs the gateway's account only where a build serves the admin", () => {
  const ai = { enabled: true, gateway: { type: "cloudflare" as const }, models: [{ id: "model" }] };
  const config = parseConfig({ ai }, context);
  const serve = (dev: boolean) => resolveServerConfig(config, process.cwd(), ASTRO, dev);

  expect(() => serve(false)).toThrow(/ai\.gateway\.accountId/);
  expect(serve(true).ai).toBeNull();
});

it("requires a deployment check for preview links", () => {
  const preview = "https://{slug}--sample.netlify.app";

  expect(() => parseConfig({ deployments: { preview } }, context)).toThrow(/deployments\.checks/);
  expect(() =>
    parseConfig({ deployments: { preview, checks: ["netlify/sample/deploy-preview"] } }, context),
  ).not.toThrow();
});
