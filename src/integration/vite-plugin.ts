import { existsSync, readFileSync } from "node:fs";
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
  /** Everything only the injected route may see: credentials’ identity, bucket, gateway. */
  serverConfig: CmsServerConfig;
  userConfigPath: string | null;
  /** The components as lowered in Node, whose schemas the server validates against. */
  components: ComponentManifest;
  /** The generated module behind `astronaut-cms:components`. */
  componentsEntry: string;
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

/**
 * Stands the Node stubs in for `astronaut-cms/editor` wherever a module runs on
 * the server: the integration loading `cms.config`, and the component wrappers
 * importing it as the site renders. The admin's editor primitives would touch
 * the DOM as they load there.
 */
export function editorStubPlugin(): Plugin {
  return {
    name: "astronaut-cms:editor-stub",
    enforce: "pre",

    resolveId(id, importer) {
      if (id !== "astronaut-cms/editor" || this.environment.config.consumer !== "server") return;

      return this.resolve("astronaut-cms/internal", importer, { skipSelf: true });
    },
  };
}

export function cmsVitePlugin(options: CmsVitePluginOptions): Plugin[] {
  const { clientConfig, serverConfig, userConfigPath, pages } = options;
  const files = (pick: (page: PageFiles) => string | null) =>
    Object.fromEntries(
      Object.entries(pages).flatMap(([key, page]) => {
        const path = pick(page);

        return path ? [[key, path]] : [];
      }),
    );

  const virtualModules: Record<string, string | ((ctx: LoadContext) => string)> = {
    // Everything the injected routes read, which no browser bundle imports. The
    // components are the ones lowered in Node, whose live `icon` and `editor`
    // drop out as JSON, so the server never loads the site's editors.
    "virtual:astronaut-cms/server": `\
export const client = ${JSON.stringify(clientConfig)};
export const server = ${JSON.stringify(serverConfig)};
export const components = ${JSON.stringify(options.components)};
export const handlers = ${lazyImports(files((page) => page.handler))};`,
    "virtual:astronaut-cms/local-storage": ({ devApi }) =>
      generateLocalStorageModule(options, devApi),
    "virtual:astronaut-cms/content": ({ watch }) =>
      generateContentModule(clientConfig, options.rootDir, watch),
    "virtual:astronaut-cms/user-config": generateUserConfigModule(
      userConfigPath,
      clientConfig,
      files((page) => page.component),
    ),
    // The media config comes along so the resolver reads no config module, which
    // would take the whole admin config into a site island that resolves an asset.
    "virtual:astronaut-cms/assets": `export const media = ${JSON.stringify(assetsMedia(clientConfig.media))};\n${generateAssetsModule(clientConfig.media, options.rootDir, options.referenced)}`,
  };

  const virtualModulesPlugin: Plugin = {
    name: "astronaut-cms:virtual-modules",
    enforce: "pre",

    resolveId(id) {
      if (id === COMPONENTS_MODULE) return options.componentsEntry;

      return id in virtualModules ? "\0" + id : undefined;
    },

    load(id) {
      const module = id.startsWith("\0") ? virtualModules[id.slice(1)] : undefined;

      if (typeof module !== "function") return module;

      return module({
        devApi: this.environment.name === DEV_API_ENVIRONMENT,
        watch: (path) => this.addWatchFile(path),
      });
    },

    // The asset maps import library files lazily, only so a render loads no
    // more than it shows. A file the site also imports statically stays in its
    // chunk, which is fine, so the warning that it does says nothing to act on.
    onLog(_level, log) {
      return !(
        log.code === "INEFFECTIVE_DYNAMIC_IMPORT" &&
        log.ids?.includes("\0virtual:astronaut-cms/assets")
      );
    },
  };

  // A server environment that discovers dependencies, such as one in workerd,
  // never scans the API route, the editor stub, or the generated components and
  // asset helpers that resolve media, so finding them while rendering would
  // reload the server mid-request. Only there, since an `include` alone turns the
  // optimizer on, and Node's SSR would then load a second copy of astro.
  // Last, so that the adapter has opted its environment into discovery.
  const optimizeDepsPlugin: Plugin = {
    name: "astronaut-cms:optimize-deps",
    configEnvironment: {
      order: "post",
      handler: (name, config) =>
        name !== "client" && config.optimizeDeps?.noDiscovery === false
          ? {
              optimizeDeps: {
                include: [
                  "astronaut-cms/assets",
                  "astronaut-cms/endpoint",
                  "astronaut-cms/internal",
                ],
              },
            }
          : undefined,
    },
  };

  return [editorStubPlugin(), virtualModulesPlugin, optimizeDepsPlugin];
}

/** What the site's resolver reads of the libraries, and so all a page that resolves an asset ships. */
function assetsMedia({ repo, s3 }: ClientMediaConfig): MediaRefConfig {
  return {
    repo: { directory: repo.directory },
    s3: s3 && { publicUrl: s3.publicUrl, ...(s3.directory != null && { directory: s3.directory }) },
  };
}

// The filesystem backend is Node-only, so it is linked in exactly where it runs:
// the dev API, which runs in Node whatever the adapter.
function generateLocalStorageModule(options: CmsVitePluginOptions, devApi: boolean): string {
  return options.serverConfig.storage.type === "local" && devApi
    ? `export { LocalStorage } from "astronaut-cms/server-local";`
    : `export const LocalStorage = null;`;
}

/**
 * How a file is loaded rather than as an image: as its URL, never inlined as a
 * data URL, which would lose its name as a download and its caching as a video.
 */
const FILE_QUERY = "?url&no-inline";

/** A path as a glob that matches it literally, as a directory may hold glob syntax. */
const escapeGlob = (path: string): string => path.replace(/[\\()[\]{}*?!+@|]/g, "\\$&");

// Emits the lazy loader maps that back `astronaut-cms/assets`, keyed by
// `libraryFile`, as the resolver looks a file up. A build maps exactly the
// library files content references, which the content check found, so it emits
// no other. Dev globs every library directory in the project instead, so a
// fresh upload resolves without a restart.
//
// The object store has nothing to bundle: its files are never in the project, so
// the resolver hands back their URL and astro treats it as a remote image. Only a
// dev run standing in for the store with the working tree globs its directory
// too, exactly as it does the repository library's.
function generateAssetsModule(
  media: ClientMediaConfig,
  rootDir: string,
  referenced: ContentCheck["referenced"] | null,
): string {
  if (referenced) {
    const imports = (kind: "image" | "file", query: string) =>
      lazyImports(
        Object.fromEntries(
          referenced.flatMap((ref) => {
            const key = ref.kind === kind && libraryFile(ref.location, media);

            return key ? [[key, join(rootDir, key) + query]] : [];
          }),
        ),
      );

    return `\
export const images = ${imports("image", "")};
export const files = ${imports("file", FILE_QUERY)};`;
  }

  // join normalizes any leading/trailing slashes into a single root-absolute base.
  const bases = libraryDirectories(media).map((dir) => escapeGlob(join("/", dir)));
  // The glob arguments have to be static literals, which is why these live here
  // rather than in the (type-checked) resolver in src/assets/index.ts.
  const glob = (pattern: string, query = "") =>
    `import.meta.glob(${JSON.stringify(bases.map((base) => `${base}/${pattern}`))}, { caseSensitive: false${query && `, query: ${JSON.stringify(query)}`} })`;

  return `\
export const images = ${glob(`**/*.{${ASTRO_IMAGE_FORMATS.join(",")}}`)};
export const files = ${glob("**/*", FILE_QUERY)};`;
}

// What `astronaut-cms/content` reads: the order behind `sortEntries`, the
// references `cacheKey` follows, and the content languages. File order is read
// off the file on every load and the file is watched, so an edit reaches the
// site without a restart.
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

    const format = dataFormatOf(path);

    fileOrder[name] =
      format && existsSync(path)
        ? [...parseMultiEntryFile(readFileSync(path, "utf-8"), format).entries.keys()]
        : [];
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
