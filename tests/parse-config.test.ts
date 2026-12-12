import { expect, it } from "vitest";
import { parseConfig } from "@/integration/parse-config";

// A key a release removed would otherwise do nothing, silently.
it("refuses a config key it does not know, naming it", () => {
  const repo = { directory: "src/assets", prune: true };
  const context = { rootDir: process.cwd(), site: undefined, dev: false, devStorage: false };

  expect(() => parseConfig({ media: { repo } }, context)).toThrow(
    /Unrecognized key: "prune"\n {2}→ at media\.repo/,
  );
  expect(() =>
    parseConfig({ media: { repo: { directory: "src/assets" } } }, context),
  ).not.toThrow();
});
