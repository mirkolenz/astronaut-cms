import { expect, it } from "vitest";
import { resolveClientConfig } from "@/integration/resolve-config";
import { cmsConfigSchema } from "@/integration/config-schema";
import { siteManifest } from "@tests/fixtures/collections";

const DEFAULT = 25 * 1024 * 1024;

const limits = (name: string, maxFileSize?: number) => {
  const s3 = {
    url: "https://s3.example.com/bucket",
    region: "auto",
    publicUrl: "https://cdn.example.com",
  };
  const config = cmsConfigSchema.parse({ media: { repo: { maxFileSize }, s3 } });
  const { media } = resolveClientConfig(config, { adapter: { name } }, false, siteManifest());

  return [media.repo.maxFileSize, media.s3?.maxFileSize];
};

it("defaults the repository library alone to what the host takes, which its config may exceed", () => {
  expect(limits("@astrojs/vercel")).toEqual([4_500_000, DEFAULT]);
  expect(limits("@astrojs/node")).toEqual([DEFAULT, DEFAULT]);
  expect(limits("@astrojs/vercel", 20_000_000)).toEqual([20_000_000, DEFAULT]);
});
