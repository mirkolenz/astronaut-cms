import type { CmsClientConfig, CmsServerConfig } from "@/integration/types";
import type { PageHandlerModule } from "@/config";
import { components } from "@tests/fixtures/user-config";
import { blogCollection } from "@tests/fixtures/collections";
import { repoMedia } from "@tests/fixtures/media";

// Stand-in for the build-time `virtual:astronaut-cms/server` module. Local
// storage, so no provider credential is involved in a test run, and one
// collection with a required field, enough to exercise the write path.
export const client: CmsClientConfig = {
  media: repoMedia([".png", ".jpg", ".svg", ".pdf"]),
  contact: null,
  locale: "en",
  contentI18n: { locales: ["en", "de"], defaultLocale: "en" },
  home: "/",
  deployments: { preview: null, site: null },
  collections: { posts: blogCollection },
  components,
  sidebar: [],
};

export const server: CmsServerConfig = {
  root: "/cms",
  trailingSlash: "ignore",
  storage: { type: "local", rootDir: process.cwd() },
  media: null,
  ai: null,
  access: null,
  session: {
    maxAgeMs: 30 * 24 * 3_600_000,
    accessCheckMs: 5 * 60_000,
  },
};

export const thumbnails: ReadonlyMap<string, string> = new Map([["deployed", "thumbnail"]]);

export const loadSiteMediaHook = async () => undefined;

export const loadCollections = async () => ({ collections: { posts: {} } });

/** The page handlers, as `virtual:astronaut-cms/server` imports them: one that echoes what it was asked. */
export const handlers: Record<string, PageHandlerModule> = {
  echo: async () => ({
    default: async ({ request, segments, editor }) =>
      Response.json(
        { method: request.method, segments, login: editor.login },
        { headers: { "cache-control": "public, max-age=31536000", "cdn-cache-control": "public" } },
      ),
  }),
};
