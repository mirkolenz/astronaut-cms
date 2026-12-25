import { expect, it } from "vitest";
import { resolveClientConfig, resolvePlatform } from "@/integration/resolve-config";
import { cmsConfigSchema, type CmsConfig } from "@/integration/config-schema";
import { siteManifest } from "@tests/fixtures/collections";

const repoLibrary = (input: CmsConfig, adapter: string) => {
  const config = cmsConfigSchema.parse(input);

  return resolveClientConfig(config, {}, false, siteManifest(), resolvePlatform(config, adapter))
    .media.repo;
};

// The host's limits are not the library's to configure away: an upload passes
// through the host and the file deploys with the site.
it("caps the repository library at the host's limits, which a config may override", () => {
  expect(
    repoLibrary({ media: { repo: { maxFileSize: 1e9 } } }, "@astrojs/cloudflare"),
  ).toMatchObject({ maxFileSize: 25 * 1024 * 1024 });
  expect(repoLibrary({}, "@astrojs/node")).toMatchObject({ maxFileSize: 25 * 1024 * 1024 });
  expect(resolvePlatform({ platform: { maxAssetSize: null } }, "@astrojs/cloudflare")).toEqual({
    maxRequestSize: 100_000_000,
    maxAssetSize: null,
  });
});
