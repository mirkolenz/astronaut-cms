import type { CmsClientConfig, CmsServerConfig } from "@/integration/types";
import type { PageHandler } from "@/config";
import { repoMedia } from "@tests/fixtures/media";

// Stand-in for the build-time `virtual:astronaut-cms/server` module. Local
// storage, so no provider credential is involved in a test run, and one
// collection with a required field, enough to exercise the write path.
export const client: CmsClientConfig = {
  storageType: "local",
  media: repoMedia([".png", ".jpg", ".svg", ".pdf"]),
  contact: null,
  locale: "en",
  contentI18n: { locales: ["en", "de"], defaultLocale: "en" },
  deployments: { preview: null, site: null },
  capabilities: { publish: null, update: false },
  collections: {
    posts: {
      name: "posts",
      type: "content",
      loaderType: "glob",
      loaderPattern: "**/*.md",
      loaderBase: "src/content/blog",
      loaderFileName: null,
      sort: { by: "id" },
      singleton: null,
      schema: { type: "object", shape: { title: { type: "string" } } },
    },
  },
};

export const server: CmsServerConfig = {
  root: "/cms",
  trailingSlash: "ignore",
  storage: { type: "local", rootDir: process.cwd() },
  media: null,
  ai: null,
  access: null,
  session: { maxAgeMs: 30 * 24 * 3_600_000, accessCheckMs: 5 * 60_000 },
};

export { components } from "@tests/fixtures/user-config";

/** A page whose handler echoes what it was asked, as `virtual:astronaut-cms/server` imports it. */
export const pages: Record<string, () => Promise<{ default: PageHandler }>> = {
  echo: async () => ({
    default: async ({ request, segments, editor }) =>
      Response.json({ method: request.method, segments, login: editor.login }),
  }),
};
