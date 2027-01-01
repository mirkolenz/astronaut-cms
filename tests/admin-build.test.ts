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
const admin = { storage: git, admin: true } as const;

async function inspectBuild(
  config: CmsConfig,
  {
    command = "build",
    redirects,
    adapter = "inspect",
  }: { command?: "build" | "serve"; redirects?: Record<string, string>; adapter?: string } = {},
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
  let imagesClosed = false;
  let content: string | null = null;
  let base = "";
  let trailingSlash = "";
  let allowedDomains: unknown[] = [];
  let islandBodyLimit = 0;
  const resolve = getViteConfig(
    {},
    {
      root,
      cacheDir: "./.cache/",
      logLevel: "silent",
      redirects,
      site: "https://example.com",
      base: "/site/",
      trailingSlash: "always",
      integrations: [cms({ adminOrigin: "https://admin.example", ...config })],
      adapter: {
        name: adapter,
        hooks: {
          "astro:config:done": ({ config }) => {
            content = findConfig(fileURLToPath(config.srcDir), "content.config");
            ({ base, trailingSlash } = config);
            ({ allowedDomains, serverIslandBodySizeLimit: islandBodyLimit } = config.security);
          },
          "astro:routes:resolved": ({ routes }) => {
            for (const route of routes) {
              if (route.origin !== "internal") patterns.push(route.pattern);
              if (route.pattern === "/_image") {
                imagesClosed = route.entrypoint.endsWith("/routes/endpoint.ts");
              }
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

  return {
    patterns: patterns.sort(),
    publicFiles,
    imagesClosed,
    thumbnails,
    base,
    trailingSlash,
    allowedDomains,
    islandBodyLimit,
  };
}

it("builds the site and the admin apart, each with the collections, and serves both in dev", async () => {
  const site = {
    patterns: ["/"],
    publicFiles: true,
    imagesClosed: false,
    thumbnails: false,
    base: "/site/",
    trailingSlash: "always",
    allowedDomains: [],
    islandBodyLimit: 1024 * 1024,
  };
  const alone = {
    patterns: ["/[...path]", "/api/[...path]"],
    publicFiles: false,
    imagesClosed: true,
    thumbnails: true,
    base: "/",
    trailingSlash: "ignore",
    allowedDomains: [],
    islandBodyLimit: 1,
  };
  const both = {
    ...site,
    patterns: ["/", "/_astronaut-cms", "/_astronaut-cms/api/[...path]"],
  };
  const media = { repo: { publicThumbnails: false } };

  expect(await inspectBuild({})).toEqual(site);
  expect(await inspectBuild({ storage: git, admin: false })).toEqual(site);
  expect(await inspectBuild({}, { command: "serve" })).toEqual(both);
  expect(await inspectBuild(admin, { command: "serve" })).toEqual(both);
  expect(await inspectBuild(admin)).toEqual(alone);
  expect(await inspectBuild({ ...admin, media })).toEqual({ ...alone, thumbnails: false });
});

it("has the Node adapter accept the admin's host", async () => {
  expect(await inspectBuild(admin, { adapter: "@astrojs/node" })).toMatchObject({
    allowedDomains: [{ hostname: "admin.example" }],
  });
});

it("rejects site redirects in a build of the admin", async () => {
  await expect(inspectBuild(admin, { redirects: { "/old": "/" } })).rejects.toThrow('route "/old"');
});

it("requires Git storage to deploy the admin", async () => {
  await expect(inspectBuild({ admin: true })).rejects.toThrow(/Git storage/);
});
