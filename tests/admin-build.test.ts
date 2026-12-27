import { existsSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "pathe";
import { getViteConfig } from "astro/config";
import { expect, it } from "vitest";
import cms, { type CmsConfig } from "@/integration";
import { findConfig } from "@/integration/config-files";
import { loadConfigs } from "@/integration/load-config";
import { project } from "@tests/fixtures/project";

const git = { type: "github", repo: "acme/site", clientId: "test" } as const;
const standalone = { storage: git, admin: "standalone" } as const;

async function inspectBuild(
  config: CmsConfig,
  command: "build" | "serve" = "build",
  redirects?: Record<string, string>,
) {
  const root = project({
    "src/pages/index.astro": "<p>Site</p>",
    "src/assets/unused.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>',
    "public/site.txt": "Site",
    "src/content.config.ts":
      'export const collections = { posts: { loader: { __cmsPattern: "**/*.md" } } };',
  });
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "dir");

  const patterns: string[] = [];
  let content: string | null = null;
  const resolve = getViteConfig(
    {},
    {
      root,
      cacheDir: "./.cache/",
      logLevel: "silent",
      redirects,
      integrations: [cms({ adminOrigin: "https://admin.example", ...config })],
      adapter: {
        name: "inspect",
        hooks: {
          "astro:config:done": ({ config }) => {
            content = findConfig(fileURLToPath(config.srcDir), "content.config");
          },
          "astro:routes:resolved": ({ routes }) => {
            for (const route of routes) {
              if (route.origin !== "internal") patterns.push(route.pattern);
            }
          },
        },
      },
    },
  );
  const vite = await resolve({ command, mode: "test" });
  const publicFiles = !!vite.publicDir && existsSync(join(vite.publicDir, "site.txt"));
  const thumbnails = existsSync(join(root, ".cache/astronaut-cms/thumbnails"));

  const { collections } = await loadConfigs(root, { content, cms: null }, null, () => {});

  expect(collections).toHaveProperty("posts");

  return { patterns: patterns.sort(), publicFiles, thumbnails };
}

it("keeps collections in every mode while isolating standalone routes and public files", async () => {
  const admin = ["/cms/[...path]", "/cms/api/[...path]"];
  const site = { patterns: ["/"], publicFiles: true, thumbnails: false };
  const both = { patterns: ["/", ...admin], publicFiles: true, thumbnails: false };
  const media = { repo: { publicThumbnails: false } };

  expect(await inspectBuild({})).toEqual(site);
  expect(await inspectBuild({ storage: git })).toEqual({ ...both, thumbnails: true });
  expect(await inspectBuild({ storage: git, media })).toEqual(both);
  expect(await inspectBuild({ storage: git, admin: "disabled" })).toEqual(site);
  expect(await inspectBuild({ admin: "disabled" }, "serve")).toEqual(both);
  expect(await inspectBuild(standalone)).toEqual({
    patterns: admin,
    publicFiles: false,
    thumbnails: true,
  });
  expect(await inspectBuild({ ...standalone, mountPoint: "/" })).toEqual({
    patterns: ["/[...path]", "/api/[...path]"],
    publicFiles: false,
    thumbnails: true,
  });
  expect(await inspectBuild(standalone, "serve")).toEqual(both);
});

it("rejects site redirects in a standalone build", async () => {
  await expect(inspectBuild(standalone, "build", { "/old": "/" })).rejects.toThrow('route "/old"');
});

it("requires Git storage to deploy the admin", async () => {
  for (const admin of ["integrated", "standalone"] as const) {
    await expect(inspectBuild({ admin })).rejects.toThrow(/Git storage/);
  }
});
