import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, normalize } from "pathe";
import type { Plugin } from "vite";
import type { CmsClientConfig, CmsServerConfig } from "@/integration/types";
import { dataFormatOf, type CollectionSort } from "@/shared/types";
import { parseMultiEntryFile } from "@/shared/content-parser";
import { referenceSchema, type ReferenceSchema } from "@/shared/entry-references";
import type { ClientMediaConfig, MediaRefConfig } from "@/shared/media";
import {
  lazyImport,
  lazyImports,
  publicModules,
  type PublicUI,
} from "@/integration/public-modules";
import type { ContentCheck } from "@/integration/check-content";
import { DEV_API_ENVIRONMENT } from "@/integration/dev-api";
import { COMPONENTS_MODULE } from "@/integration/codegen";
import { adminFeatures, serverFeatures, type Features } from "@/integration/features";

export interface CmsVitePluginOptions {
  clientConfig: CmsClientConfig;
  /** Everything only the injected route may see: credentials’ identity, bucket, gateway. Null where no admin is served. */
  serverConfig: CmsServerConfig | null;
  features: Features;
  ui: PublicUI;
  siteMediaPath: string | null;
  handlers: Record<string, string>;
  /** The site's `cms.config`. */
  configPath: string | null;
  /** The generated module behind `astronaut-cms:components`. */
  componentsEntry: string;
  collectionsEntry: string;
  rootDir: string;
  /** The library files a build bundles, null to glob every one, as dev does. */
  referenced: ContentCheck["referenced"] | null;
  /** The thumbnails of the repository images by version. */
  thumbnails: ReadonlyMap<string, string>;
}

/** What a module generated per load is told: whether it runs in the dev API, and how to watch a file. */
interface LoadContext {
  devApi: boolean;
  watch: (path: string) => void;
}

export function cmsVitePlugin(options: CmsVitePluginOptions): Plugin[] {
  const { clientConfig, serverConfig, features, ui, handlers } = options;
  const browser: Record<string, () => string> = {
    ...publicModules(ui, {
      media: assetsMedia(clientConfig.media),
      rootDir: options.rootDir,
      referenced: options.referenced,
    }),
    "virtual:astronaut-cms/admin-features": () => adminFeatures(features),
  };
  const server: Record<string, (ctx: LoadContext) => string> = {
    // Only the server imports the site metadata and schemas.
    ...(serverConfig && {
      "virtual:astronaut-cms/server": () => `\
export const client = ${JSON.stringify(clientConfig)};
export const server = ${JSON.stringify(serverConfig)};
export const loadCollections = ${lazyImport(options.collectionsEntry)};
export const loadSiteMediaHook = ${
        options.siteMediaPath
          ? `async () => (await import(${JSON.stringify(options.siteMediaPath)})).hooks.isSiteMedia`
          : "() => Promise.resolve(undefined)"
      };
export const thumbnails = new Map(${JSON.stringify([...options.thumbnails])});
export const handlers = ${lazyImports(handlers)};`,
    }),
    // The filesystem backend is Node-only, so it is linked in exactly where it runs:
    // the dev API, which runs in Node whatever the adapter.
    "virtual:astronaut-cms/local-storage": ({ devApi }) =>
      serverConfig?.storage.type === "local" && devApi
        ? `export { LocalObjectStore, LocalStorage } from "astronaut-cms/server-local";`
        : `export const LocalObjectStore = null;
export const LocalStorage = null;`,
    "virtual:astronaut-cms/server-features": () => serverFeatures(features),
    "virtual:astronaut-cms/content": ({ watch }) =>
      generateContentModule(clientConfig, options.rootDir, watch),
  };
  // What a custom page must not publish, also by its real path, which Vite follows symlinks to.
  const privateFiles = new Set(
    [options.configPath, ...Object.values(handlers)].flatMap((path) =>
      path ? [path, normalize(realpathSync(path))] : [],
    ),
  );

  const virtualModulesPlugin: Plugin = {
    name: "astronaut-cms:virtual-modules",
    enforce: "pre",

    configResolved(config) {
      if (config.command !== "serve") return;

      // Linked checkouts keep the admin stylesheet and fonts outside the site.
      const styles = new URL(".", import.meta.resolve("astronaut-cms/styles.css"));
      config.server.fs.allow.push(fileURLToPath(styles));
    },

    resolveId(id, importer) {
      if (id === COMPONENTS_MODULE) return options.componentsEntry;

      // Resolve from the CMS even when its dependencies are nested or the site links a checkout.
      if (id === "lucide-react" && importer === "\0virtual:astronaut-cms/ui") {
        return this.resolve(id, fileURLToPath(import.meta.url));
      }

      return Object.hasOwn(browser, id) || Object.hasOwn(server, id) ? "\0" + id : undefined;
    },

    load(id) {
      const [path = id] = id.split("?", 1);
      const isBrowser = this.environment.config.consumer !== "server";

      if (isBrowser && privateFiles.has(path)) {
        this.error(`Server-only CMS config or page handler imported by browser code: ${path}`);
      }

      if (!id.startsWith("\0virtual:astronaut-cms/")) return;

      const name = id.slice(1);

      if (browser[name]) return browser[name]();
      if (isBrowser) this.error(`Server-only CMS module imported by browser code: ${name}`);

      return server[name]?.({
        devApi: this.environment.name === DEV_API_ENVIRONMENT,
        watch: (path) => this.addWatchFile(path),
      });
    },

    // The asset maps import files lazily, so a file the site also imports statically
    // warns of an ineffective dynamic import, which says nothing to act on.
    onLog(_level, log) {
      return !(
        log.code === "INEFFECTIVE_DYNAMIC_IMPORT" &&
        log.ids?.some(
          (id) => id === "\0virtual:astronaut-cms/images" || id === "\0virtual:astronaut-cms/files",
        )
      );
    },
  };

  // A server environment that discovers dependencies, such as workerd, never scans
  // the API route and the generated helpers, so finding them mid-request reloads
  // the server. Only there, since an `include` alone turns the optimizer on and
  // Node's SSR would load a second copy of astro. Last, after the adapter opted in.
  const optimizeDepsPlugin: Plugin = {
    name: "astronaut-cms:optimize-deps",
    configEnvironment: {
      order: "post",
      handler: (name, config) =>
        name !== "client" && config.optimizeDeps?.noDiscovery === false
          ? {
              optimizeDeps: {
                include: [
                  "astronaut-cms/images",
                  "astronaut-cms/files",
                  "astronaut-cms/endpoint",
                  "astronaut-cms/internal",
                  ...(features.assistant ? ["astronaut-cms/server-assistant"] : []),
                  "astronaut-cms/ui/alert",
                  "astronaut-cms/ui/button",
                  "astronaut-cms/ui/card",
                ],
              },
            }
          : undefined,
    },
  };

  return [virtualModulesPlugin, optimizeDepsPlugin];
}

/** What the site's resolver reads of the libraries, and so all a page that resolves an asset ships. */
function assetsMedia({ repo, s3 }: ClientMediaConfig): MediaRefConfig {
  return {
    repo: { directory: repo.directory },
    s3: s3 && { publicUrl: s3.publicUrl, ...(s3.directory != null && { directory: s3.directory }) },
  };
}

/** The ids of a `file()` collection's file in order, none for a file that is missing or half-edited. */
function entryOrder(path: string): string[] {
  const format = dataFormatOf(path);

  if (!format || !existsSync(path)) return [];

  try {
    return [...parseMultiEntryFile(readFileSync(path, "utf-8"), format).entries.keys()];
  } catch {
    return [];
  }
}

// What `astronaut-cms/content` reads: the order behind `sortEntries`, the references
// `cacheKey` follows, and the content languages. The file order is watched.
function generateContentModule(
  { collections, contentI18n }: CmsClientConfig,
  rootDir: string,
  watch: (path: string) => void,
): string {
  const sorts: Record<string, CollectionSort> = {};
  const fileOrder: Record<string, string[]> = {};
  const references: Record<string, ReferenceSchema> = {};

  for (const { name, sort, loaderFileName, schema } of Object.values(collections)) {
    if (sort.by !== "id") sorts[name] = sort;

    const referenced = schema && referenceSchema(schema);

    if (referenced) references[name] = referenced;

    // A file sort is only accepted on a file() collection, which names its file.
    if (sort.by !== "file" || !loaderFileName) continue;

    const path = join(rootDir, loaderFileName);

    watch(path);

    fileOrder[name] = entryOrder(path);
  }

  return `\
export const sorts = ${JSON.stringify(sorts)};
export const fileOrder = ${JSON.stringify(fileOrder)};
export const references = ${JSON.stringify(references)};
export const contentI18n = ${JSON.stringify(contentI18n)};`;
}
