import { expect, it } from "vitest";
import { parseConfig } from "@/integration/parse-config";
import { resolveServerStorage } from "@/integration/resolve-config";

const context = { rootDir: process.cwd(), site: undefined, dev: false, devStorage: false };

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

it("needs the client id only to serve the admin", () => {
  const config = parseConfig(
    { admin: false, storage: { type: "gitlab", project: "acme/site" } },
    context,
  );

  expect(() => resolveServerStorage(config, process.cwd())).toThrow(/storage\.clientId/);
});

it("skips access in dev, which has no proxy in front of it", () => {
  const access = { type: "cloudflare", teamDomain: "", audience: "" } as const;

  expect(() => parseConfig({ access }, context)).toThrow(/access\.teamDomain/);
  expect(() => parseConfig({ access }, { ...context, dev: true })).not.toThrow();
});
