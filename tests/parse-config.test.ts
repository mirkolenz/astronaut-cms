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
