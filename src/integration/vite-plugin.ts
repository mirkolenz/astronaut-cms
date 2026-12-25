import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "pathe";
import type { Plugin } from "vite";
import type { CmsClientConfig, CmsServerConfig } from "@/integration/types";
import { dataFormatOf, type CollectionSort } from "@/shared/types";
import type { ComponentManifest } from "@/internal/user-config";
import { parseMultiEntryFile } from "@/shared/content-parser";
import { referenceSchema, type ReferenceSchema } from "@/shared/entry-references";
import { ASTRO_IMAGE_FORMATS } from "@/shared/image-formats";
import {
  libraryDirectories,
  libraryFile,
  type ClientMediaConfig,
  type MediaRefConfig,
} from "@/shared/media";
import type { ContentCheck } from "@/integration/check-content";
import type { PageFiles } from "@/integration/load-config";
import { DEV_API_ENVIRONMENT } from "@/integration/dev-api";
import { COMPONENTS_MODULE } from "@/integration/component-codegen";

export interface CmsVitePluginOptions {
  clientConfig: CmsClientConfig;
  /** Everything only the injected route may see: credentials’ identity, bucket, gateway. Null where no admin is served. */
  serverConfig: CmsServerConfig | null;
  userConfigPath: string | null;
  /** The components as lowered in Node, whose schemas the server validates against. */
  components: ComponentManifest;
  /** The generated module behind `astronaut-cms:components`. */
  componentsEntry: string;
  collectionsEntry: string;
  /** The component and handler files of each page of `sidebar`, by key. */
  pages: Record<string, PageFiles>;
  rootDir: string;
  /** The library files a build bundles, null to glob every one, as dev does. */
  referenced: ContentCheck["referenced"] | null;
}

/** What a module generated per load is told: whether it runs in the dev API, and how to watch a file. */
interface LoadContext {
  devApi: boolean;
  watch: (path: string) => void;
}

export function cmsVitePlugin(options: CmsVitePluginOptions): Plugin[] {
  const { clientConfig, serverConfig, userConfigPath, pages } = options;
  const files = (kind: keyof PageFiles) =>
    Object.fromEntries(
      Object.entries(pages).flatMap(([key, { [kind]: path }]) => (path ? [[key, path]] : [])),
    );

  const virtualModules: Record<string, string | ((ctx: LoadContext) => string)> = {
    // Everything the injected routes read, which no browser bundle imports. The
    // components are the ones lowered in Node, whose live `icon` drops out as JSON.
    ...(serverConfig && {
      "virtual:astronaut-cms/server": `\
export const client = ${JSON.stringify(clientConfig)};
export const server = ${JSON.stringify(serverConfig)};
export const components = ${JSON.stringify(options.components)};
export const loadCollections = ${lazyImport(options.collectionsEntry)};
export const loadSiteMediaHook = ${
        userConfigPath
          ? `async () => (await import(${JSON.stringify(userConfigPath)})).hooks?.isSiteMedia`
          : "() => Promise.resolve(undefined)"
      };
export const handlers = ${lazyImports(files("handler"))};`,
    }),
    // The filesystem backend is Node-only, so it is linked in exactly where it runs:
    // the dev API, which runs in Node whatever the adapter.
    "virtual:astronaut-cms/local-storage": ({ devApi }) =>
      serverConfig?.storage.type === "local" && devApi
        ? `export { LocalObjectStore, LocalStorage } from "astronaut-cms/server-local";`
        : `export const LocalObjectStore = null;
export const LocalStorage = null;`,
    "virtual:astronaut-cms/content": ({ watch }) =>
      generateContentModule(clientConfig, options.rootDir, watch),
    "virtual:astronaut-cms/user-config": generateUserConfigModule(
      userConfigPath,
      clientConfig,
      files("component"),
    ),
    // The media config comes along so the resolver reads no config module, which
    // would take the whole admin config into a site island that resolves an asset.
    "virtual:astronaut-cms/media": `export const media = ${JSON.stringify(assetsMedia(clientConfig.media))};`,
    "virtual:astronaut-cms/images": () => generateAssetsModule("image", options),
    "virtual:astronaut-cms/files": () => generateAssetsModule("file", options),
  };

  const virtualModulesPlugin: Plugin = {
    name: "astronaut-cms:virtual-modules",
    enforce: "pre",

    configResolved(config) {
      if (config.command !== "serve") return;

      // Linked checkouts keep the admin stylesheet and fonts outside the site.
      const styles = new URL(".", import.meta.resolve("astronaut-cms/styles.css"));
      config.server.fs.allow.push(fileURLToPath(styles));
    },

    resolveId(id) {
      if (id === COMPONENTS_MODULE) return options.componentsEntry;

      return Object.hasOwn(virtualModules, id) ? "\0" + id : undefined;
    },

    load(id) {
      const module = id.startsWith("\0") ? virtualModules[id.slice(1)] : undefined;

      if (typeof module !== "function") return module;

      return module({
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

/** Loads a file as its URL, never inlined as a data URL, which would lose its name as a download. */
const FILE_QUERY = "?url&no-inline";

/** A path as a glob that matches it literally, as a directory may hold glob syntax. */
const escapeGlob = (path: string): string => path.replace(/[\\()[\]{}*?!+@|]/g, "\\$&");

/** Bundle exactly the referenced files of this kind. Dev globs the library so new uploads resolve immediately. */
function generateAssetsModule(
  kind: "image" | "file",
  { clientConfig: { media }, rootDir, referenced }: CmsVitePluginOptions,
): string {
  const query = kind === "file" ? FILE_QUERY : undefined;

  if (referenced) {
    const files = Object.fromEntries(
      referenced.flatMap((ref) => {
        const key = ref.kind === kind && libraryFile(ref.location, media);

        return key ? [[key.normalize("NFC"), join(rootDir, key) + (query ?? "")]] : [];
      }),
    );

    return `export default ${lazyImports(files)};`;
  }

  const pattern = kind === "image" ? `**/*.{${ASTRO_IMAGE_FORMATS.join(",")}}` : "**/*";
  const paths = libraryDirectories(media).map((dir) => `${escapeGlob(join("/", dir))}/${pattern}`);

  return `export default import.meta.glob(${JSON.stringify(paths)}, ${JSON.stringify({ caseSensitive: false, query })});`;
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

/** A function importing `path` on first use. */
const lazyImport = (path: string) => `() => import(${JSON.stringify(path)})`;

/** An object literal importing the file of each key on first use. */
function lazyImports(modules: Record<string, string>): string {
  const entries = Object.entries(modules).map(
    ([key, path]) => `${JSON.stringify(key)}: ${lazyImport(path)}`,
  );

  return `{ ${entries.join(", ")} }`;
}

// The languages are inlined rather than imported from the content module, which
// watches the file-sorted collections and would reload the admin on every save.
function generateUserConfigModule(
  configPath: string | null,
  { contentI18n }: CmsClientConfig,
  pages: Record<string, string>,
): string {
  const source = configPath
    ? `import * as config from ${JSON.stringify(configPath)};`
    : "const config = {};";

  return `\
${source}
import { processUserModule } from "astronaut-cms/internal";
export const { components, collectionIcons, sidebar, hooks } = processUserModule(config, ${JSON.stringify(contentI18n)}, ${lazyImports(pages)});`;
}
