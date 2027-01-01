import { expect, it } from "vitest";
import { parseConfig } from "@/integration/parse-config";
import { resolveServerConfig, resolveServerStorage } from "@/integration/resolve-config";

const context = { rootDir: process.cwd(), site: undefined, dev: false, devStorage: false };
const ASTRO: Parameters<typeof resolveServerConfig>[2] = {
  base: "/",
  site: "https://site.example/base/",
};

const adminOrigin = "https://cms.example";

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

it("serves a deployed admin on one origin, never on the site's", () => {
  const origin = (adminOrigin?: string, dev = false, site = ASTRO.site) =>
    resolveServerConfig(parseConfig({ adminOrigin }, context), "/", { ...ASTRO, site }, dev)
      .adminOrigin;

  expect(origin("https://CMS.example:8443/")).toBe("https://cms.example:8443");
  expect(origin("http://localhost:4321")).toBe("http://localhost:4321");
  expect(origin(adminOrigin, true)).toBeUndefined();
  expect(origin(undefined, true, "")).toBeUndefined();

  expect(() => origin()).toThrow(/needs 'adminOrigin'/);
  expect(() => origin(adminOrigin, false, "")).toThrow(/needs 'site'/);
  // Another port of the site's host shares its cookies.
  expect(() => origin("https://site.example:8443")).toThrow(/its own/);
});

it("rejects an object store on the address of the site or the admin", () => {
  const library = (publicUrl: string) => () =>
    parseConfig(
      {
        adminOrigin,
        media: { s3: { url: "https://s3.example/media", region: "auto", publicUrl } },
      },
      { ...context, site: ASTRO.site },
    );

  expect(library("https://cdn.example/media")).not.toThrow();
  expect(library("https://site.example/media")).toThrow(/must not be at/);
  expect(library("https://cms.example/media")).toThrow(/must not be at/);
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
  const config = parseConfig({ adminOrigin, privacyUrl, legalNoticeUrl }, context);

  expect(resolveServerConfig(config, "/", ASTRO, false)).toMatchObject({
    privacyUrl,
    legalNoticeUrl,
  });

  for (const privacyUrl of ["not a URL", "javascript:void(0)", "http://site.example/privacy"]) {
    expect(() => parseConfig({ privacyUrl }, context)).toThrow(/privacyUrl/);
  }
});

it("needs 'admin' to be set with Git storage, and the client id only to serve it", () => {
  const storage = { type: "gitlab", project: "acme/site" } as const;
  const config = parseConfig({ admin: false, storage }, context);

  expect(() => parseConfig({ storage }, { ...context, devStorage: true })).toThrow(/'admin'/);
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
  const config = parseConfig({ adminOrigin, access: { type: "cloudflare" } }, context);
  const serve = (dev: boolean) => resolveServerConfig(config, process.cwd(), ASTRO, dev);

  expect(() => serve(false)).toThrow(/access\.audience/);
  expect(() => serve(true)).not.toThrow();
  expect(() => parseConfig({ access: { type: "cloudflare", teamDomain: "" } }, context)).toThrow(
    /access\.teamDomain/,
  );
});

it("needs the gateway's account only where a build serves the admin", () => {
  const ai = { enabled: true, gateway: { type: "cloudflare" as const }, models: [{ id: "model" }] };
  const config = parseConfig({ adminOrigin, ai }, context);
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
