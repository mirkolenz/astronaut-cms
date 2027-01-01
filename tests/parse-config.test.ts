import { expect, it } from "vitest";
import { cmsConfigSchema } from "@/integration/config-schema";
import { parseConfig } from "@/integration/parse-config";
import { resolveServerConfig, resolveServerStorage } from "@/integration/resolve-config";

const context = { rootDir: process.cwd(), site: undefined, dev: false, devStorage: false };
const ASTRO: Parameters<typeof resolveServerConfig>[2] = {
  base: "/",
  trailingSlash: "ignore",
  site: "https://site.example/base/",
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

it("serves the admin on one origin, which only an integrated build takes from site", () => {
  const origin = (config: Parameters<typeof parseConfig>[0], dev = false, site = ASTRO.site) =>
    resolveServerConfig(parseConfig(config, context), "/", { ...ASTRO, site }, dev).adminOrigin;

  expect(origin({})).toBe("https://site.example");
  expect(() => origin({ admin: "standalone" })).toThrow(/adminOrigin/);
  expect(() => origin({}, false, "")).toThrow(/adminOrigin/);
  expect(() => origin({}, false, "http://site.example")).toThrow(/HTTPS/);
  expect(origin({}, true, "")).toBeUndefined();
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

it("only accepts public HTTPS links for operator notices", () => {
  const privacyUrl = "https://site.example/privacy";
  const legalNoticeUrl = "https://site.example/imprint";
  const config = parseConfig({ privacyUrl, legalNoticeUrl }, context);

  expect(resolveServerConfig(config, "/", ASTRO, false)).toMatchObject({
    privacyUrl,
    legalNoticeUrl,
  });

  for (const privacyUrl of ["not a URL", "javascript:void(0)", "http://site.example/privacy"]) {
    expect(() => parseConfig({ privacyUrl }, context)).toThrow(/privacyUrl/);
  }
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
