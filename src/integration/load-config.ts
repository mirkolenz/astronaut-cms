import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { icons as lucide } from "lucide-react";
import { relative, resolve } from "pathe";
import { build, createRunnableDevEnvironment, resolveConfig, type Alias } from "vite";
import { zodToFieldSchema } from "@/shared/zod-to-field";
import { isRecord, objectShape, type FieldSchema } from "@/shared/field-schema";
import {
  processUserConfig,
  type CmsConfigModule,
  type ComponentManifest,
  type SidebarItem,
} from "@/internal/user-config";
import { componentLookup } from "@/shared/component-lookup";
import type {
  CollectionOptions,
  ComponentDefinition,
  ComponentIcon,
  HooksOptions,
  SidebarEntry,
} from "@/config";
import { resolveSchema, type RawCollection, type LoaderMarker } from "@/internal/loader-stubs";
import {
  DEFAULT_SORT,
  dataFormatOf,
  findFixedEntries,
  singletonEntry,
  type CollectionManifest,
  type CollectionManifestEntry,
} from "@/shared/types";
import { errorMessage } from "@/shared/errors";
import { slugId } from "@/shared/validation";
import type { ContentI18n } from "@/shared/i18n";
import type { PublicUI } from "@/integration/public-modules";

/**
 * The user's two config files, read in Node and lowered to serializable
 * manifests. They load through Vite, as astro loads its own config, so an import
 * resolves as it does in the site, tsconfig `paths` included.
 */

// The two build-time-only Astro modules a content config imports, matched exactly
// since an alias also claims every subpath of its key. Everything else runs for real.
const ALIASES: Alias[] = [/^astro:content$/, /^astro\/loaders$/].map((find) => ({
  find,
  replacement: "astronaut-cms/internal",
}));

/** Bundle only the site's modules with the same loader aliases used for discovery. */
export async function serverCollections(root: string, entry: string): Promise<string> {
  const result = await build({
    root,
    configFile: false,
    envDir: false,
    logLevel: "error",
    resolve: { alias: ALIASES, tsconfigPaths: true },
    ssr: { external: true },
    build: {
      ssr: entry,
      write: false,
      target: "esnext",
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });

  const chunk = "output" in result && result.output[0];

  if (!chunk || chunk.type !== "chunk") throw new Error("Cannot bundle the content schemas.");

  return chunk.code;
}

/** Imports a config module, typed as the exports the caller reads. */
type ConfigImport = <T>(path: string) => Promise<T>;

/** Resolves an import as a module of `importer` would, to its file or null. */
type ConfigResolve = (id: string, importer: string) => Promise<string | null>;

/** The file `specifier` resolves to from `importer`, or null where it names none that exists. */
async function existingFile(
  resolve: ConfigResolve,
  specifier: string,
  importer: string,
): Promise<string | null> {
  const file = await resolve(specifier, importer);

  return file && existsSync(file) ? file : null;
}

const RUNNER = "astronaut_cms_config";

/**
 * Runs `load` against one throwaway Vite runner, so the modules both configs
 * import are evaluated once. A config that fails to load is an error to raise,
 * not to degrade around.
 */
async function withConfigImport<T>(
  rootDir: string,
  load: (load: ConfigImport, resolve: ConfigResolve) => Promise<T>,
) {
  const config = await resolveConfig(
    {
      configFile: false,
      envDir: false,
      root: rootDir,
      logLevel: "error",
      // Astro preserves JSX for its renderers. This runner reads the site's React icons directly.
      oxc: { jsx: { runtime: "automatic", importSource: "react" } },
      resolve: { alias: ALIASES, tsconfigPaths: true },
      // Dependencies run in Node as they are, as astro's own config loader has them.
      environments: {
        [RUNNER]: {
          consumer: "server",
          dev: { moduleRunnerTransform: true },
          resolve: { external: true, mainFields: [], conditions: ["node"] },
        },
      },
    },
    "serve",
  );
  const environment = createRunnableDevEnvironment(RUNNER, config, { hot: false });

  await environment.init();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => environment.close());

  const value = await load(
    async <M>(path: string) => {
      try {
        return await environment.runner.import<M>(path);
      } catch (error) {
        throw new Error(`astronaut-cms: failed to load ${path}: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    },
    async (id, importer) => (await environment.pluginContainer.resolveId(id, importer))?.id ?? null,
  );
  // The site's own modules the configs import, packages being external.
  const dependencies = [...environment.moduleGraph.fileToModulesMap.keys()].filter(
    (path) => !path.includes("/node_modules/"),
  );

  return { value, dependencies };
}

/** Whether a loader is a `glob()` or `file()` stub, rather than one the CMS cannot mirror. */
const isLoaderMarker = (loader: unknown): loader is LoaderMarker =>
  typeof loader === "object" &&
  loader !== null &&
  ("__cmsPattern" in loader || "__cmsFileName" in loader);

/**
 * A loader path as the CMS addresses entries, relative to the project root.
 * astro accepts `./src/x`, `src/x`, an absolute path and a file URL alike, and
 * the storage backends compare paths as plain strings.
 */
function rootRelative(rootDir: string, path: string | URL | null | undefined): string | null {
  if (path == null) return null;

  return relative(rootDir, resolve(rootDir, typeof path === "string" ? path : fileURLToPath(path)));
}

/**
 * A `file()` loader with a parser of its own, or a file the CMS cannot parse, is
 * a source collection, whose file the admin edits as text.
 */
function loaderType(loader: LoaderMarker): CollectionManifestEntry["loaderType"] {
  if (loader.__cmsFileName == null) return "glob";

  return loader.__cmsCustomParser || !dataFormatOf(loader.__cmsFileName) ? "source" : "file";
}

/** A collection as the content config declares it, before `cms.config` adds its options. */
type DeclaredCollection = Omit<CollectionManifestEntry, "i18n" | "fixedEntries">;

/**
 * Loads the user's content config and lowers every collection into a fully
 * serializable {@link DeclaredCollection}, each in astro's own id order until
 * `cms.config` says otherwise.
 */
async function loadCollections(
  load: ConfigImport,
  rootDir: string,
  contentConfigPath: string,
  i18n: ContentI18n | null,
  warn: (message: string) => void,
): Promise<Record<string, DeclaredCollection>> {
  const mod = await load<{ collections?: Record<string, RawCollection> }>(contentConfigPath);
  const manifest: Record<string, DeclaredCollection> = {};
  const unmirrored: string[] = [];

  for (const [name, collection] of Object.entries(mod.collections ?? {})) {
    const loader = collection.loader;

    // An inline loader, or one wrapping glob(), loads files the CMS cannot tell.
    if (!isLoaderMarker(loader)) {
      unmirrored.push(name);
      continue;
    }

    const rawSchema = resolveSchema(collection);

    if (loader.__cmsCustomId) {
      warn(
        `Collection "${name}" passes its own generateId to glob(), which the CMS cannot mirror. The admin names its entries by astro's default ids, so a reference it writes may not resolve.`,
      );
    }

    manifest[name] = {
      name,
      type: collection.type === "data" || loader.__cmsFileName != null ? "data" : "content",
      schema: rawSchema == null ? null : zodToFieldSchema(rawSchema, i18n),
      loaderType: loaderType(loader),
      loaderPattern: loader.__cmsPattern ?? null,
      loaderBase: rootRelative(rootDir, loader.__cmsBase),
      loaderFileName: rootRelative(rootDir, loader.__cmsFileName),
      sort: DEFAULT_SORT,
    };
  }

  if (unmirrored.length > 0) {
    warn(
      `The collections ${unmirrored.map((name) => `"${name}"`).join(", ")} use a loader other than astro's glob() or file(), which the CMS cannot mirror, so the admin leaves them out.`,
    );
  }

  return manifest;
}

// The field types holding one value a field sort can compare.
const SORTABLE_TYPES = new Set<FieldSchema["type"] | undefined>([
  "string",
  "number",
  "boolean",
  "date",
  "enum",
  "literal",
  "reference",
]);

const fail = (why: string): never => {
  throw new Error(`cms.config collections: ${why}`);
};

/**
 * The content config's collections with the options `cms.config` gives them.
 * An option naming no collection, a file order for entries that are separate
 * files, a field order by no comparable field, or a localized collection
 * without content languages, is a mistake the site would otherwise never notice.
 */
function withOptions(
  collections: Record<string, DeclaredCollection>,
  options: Record<string, CollectionOptions>,
  i18n: ContentI18n | null,
): CollectionManifest {
  const unknown = Object.keys(options).find((name) => !Object.hasOwn(collections, name));

  if (unknown !== undefined) fail(`"${unknown}" is not a collection of the content config.`);

  const manifest = Object.entries(collections).map(([name, collection]) => {
    const { sort, label, description, icon, preview, titleField, localized } = options[name] ?? {};

    if (sort?.by === "file" && collection.loaderType !== "file") {
      fail(
        `"${name}" cannot sort by file, which needs a file() collection of JSON, YAML or TOML without a parser of its own. ${collection.loaderType === "glob" ? "The entries of a glob() collection are separate files." : "The CMS edits the file of a source collection as text, so it knows no order of its entries."}`,
      );
    }

    if (
      sort?.by === "field" &&
      !SORTABLE_TYPES.has(objectShape(collection.schema)?.[sort.field]?.type)
    ) {
      fail(
        `"${name}" cannot sort by "${sort.field}", which needs a top-level field of type ${[...SORTABLE_TYPES].join(", ")}.`,
      );
    }

    if (localized && collection.loaderType !== "glob") {
      fail(
        `"${name}" cannot be localized, which needs a glob() collection. The entries of a file() collection share one file.`,
      );
    }

    if (localized && !i18n) {
      fail(`"${name}" is localized, which needs content languages. Set \`i18n\` in astro.config.`);
    }

    // Astro lowercases entry ids, so a directory like `en-US` never matches the ids of its entries.
    if (localized && i18n?.locales.some((locale) => locale !== slugId(locale))) {
      fail(
        `"${name}" is localized, which needs lowercase locale paths in astro.config, such as { path: "en-us", codes: ["en-US"] }.`,
      );
    }

    const field =
      titleField === undefined ? undefined : objectShape(collection.schema)?.[titleField];
    // A localized() field titles an entry in the default language.
    const titleLocale =
      field?.type === "object" && field.localized ? i18n?.defaultLocale : undefined;
    const title = titleLocale === undefined ? field : objectShape(field)?.[titleLocale];

    if (titleField !== undefined && title?.type !== "string") {
      fail(
        `"${name}" cannot take its titles from "${titleField}", which needs a top-level string field or a localized() one.`,
      );
    }

    const resolved = {
      ...collection,
      sort: sort ?? collection.sort,
      label,
      icon,
      description,
      preview,
      titleField,
      titleLocale,
      i18n: localized ? i18n : null,
    };

    const entry = { ...resolved, fixedEntries: findFixedEntries(resolved) };

    if (titleField !== undefined && singletonEntry(entry)) {
      fail(
        `"${name}" has a single entry, which the admin titles by the collection's label, so it takes no titleField.`,
      );
    }

    return [name, entry] as const;
  });

  return Object.fromEntries(manifest);
}

/** What {@link loadConfigs} reads off the site's two configs. */
interface LoadedConfigs {
  collections: CollectionManifest;
  components: ComponentManifest;
  sidebar: SidebarItem[];
  ui: PublicUI;
  siteMediaPath: string | null;
  handlers: Record<string, string>;
  /** The file of each component's `component`, by name, nested ones included. */
  componentFiles: Record<string, string>;
  /** The site's files the configs import, themselves included, whose edits change all of the above. */
  dependencies: string[];
}

/**
 * Read both configs in Node. Only `cms.client` beside `cms.config` and page components enter the browser build.
 */
export async function loadConfigs(
  rootDir: string,
  paths: { content: string | null; cms: string | null },
  i18n: ContentI18n | null,
  warn: (message: string) => void,
): Promise<LoadedConfigs> {
  const { value, dependencies } = await withConfigImport(rootDir, async (load, resolve) => {
    const [collections, cms] = await Promise.all([
      paths.content ? loadCollections(load, rootDir, paths.content, i18n, warn) : {},
      paths.cms ? load<CmsConfigModule>(paths.cms) : undefined,
    ]);

    const manifest = withOptions(collections, cms?.collections ?? {}, i18n);
    const components = processUserConfig(cms?.components, i18n);

    if (cms && ("hooks" in cms || "icons" in cms)) {
      throw new Error("cms.config: export hooks and icons from cms.client in the same directory.");
    }

    const [componentFiles, { sidebar, pages, handlers }, clientPath] = await Promise.all([
      paths.cms && cms?.components
        ? resolveComponents(cms.components, manifest, paths.cms, resolve)
        : {},
      paths.cms && cms?.sidebar
        ? resolveSidebar(cms.sidebar, paths.cms, resolve)
        : { sidebar: [], pages: {}, handlers: {} },
      paths.cms ? existingFile(resolve, "./cms.client", paths.cms) : null,
    ]);

    const client = clientPath
      ? await load<{ icons?: Record<string, ComponentIcon>; hooks?: HooksOptions }>(clientPath)
      : {};
    const { icons = {} } = client;

    if (!isRecord(icons)) throw new Error("cms.client: expected an object of icons.");

    const selected = new Set<keyof typeof lucide>();

    for (const { icon } of [
      ...Object.values(manifest),
      ...componentLookup(components).values(),
      ...sidebar,
    ]) {
      if (icon == null) continue;

      if (typeof icon === "string" && Object.hasOwn(icons, icon)) continue;

      if (typeof icon !== "string") {
        throw new Error("cms.config: icons are names. Export components as `icons` of cms.client.");
      }

      if (!Object.hasOwn(lucide, icon)) {
        throw new Error(
          `cms.config: unknown icon "${icon}". Use a Lucide name or register it in cms.client.`,
        );
      }

      selected.add(icon);
    }

    return {
      collections: manifest,
      components,
      componentFiles,
      sidebar,
      handlers,
      siteMediaPath: client.hooks?.isSiteMedia ? clientPath : null,
      ui: { clientPath, pages, lucide: [...selected] },
    };
  });

  return { ...value, dependencies };
}

/**
 * Each component's file, resolved as an import of `cms.config` itself, so the
 * site's aliases apply. A missing file or a collection the content config lacks
 * fails here rather than later.
 */
async function resolveComponents(
  components: Record<string, ComponentDefinition>,
  collections: CollectionManifest,
  configPath: string,
  resolve: ConfigResolve,
): Promise<Record<string, string>> {
  // processUserConfig has refused a name defined twice, so a repeated name is a reused definition.
  const unique = componentLookup(components);
  const files = await Promise.all(
    unique.entries().map(async ([name, { component, collections: targets = [] }]) => {
      const unknown = targets.find((collection) => !Object.hasOwn(collections, collection));

      if (unknown !== undefined) {
        throw new Error(
          `cms.config components: ${name} lists "${unknown}", which is not a collection of the content config.`,
        );
      }

      const file = component ? await existingFile(resolve, component, configPath) : null;

      if (!file) {
        throw new Error(
          `cms.config components: ${name} renders with ${component ? `"${component}", which names no file` : "no component"}. Set its \`component\` to the .astro file, such as "@/components/${name}.astro".`,
        );
      }

      return [name, file] as const;
    }),
  );

  return Object.fromEntries(files);
}

/** A key of `sidebar`, which names its page in the admin's URLs. */
const SIDEBAR_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The items of `sidebar` with the files of its pages and handlers by key. */
async function resolveSidebar(
  entries: Record<string, SidebarEntry>,
  configPath: string,
  resolve: ConfigResolve,
) {
  const invalid = Object.keys(entries).find((key) => !SIDEBAR_KEY.test(key));

  if (invalid !== undefined) {
    throw new Error(
      `cms.config sidebar: "${invalid}" has to be lowercase letters and digits joined by hyphens, since it names the page in URLs.`,
    );
  }

  const pages: Promise<readonly [string, string]>[] = [];
  const handlers: Promise<readonly [string, string]>[] = [];
  const sidebar = Object.entries(entries).map(([key, options]): SidebarItem => {
    const item = { key, label: options.label, icon: options.icon };

    if ("href" in options) {
      // Any base tells whether the admin can resolve it against the site.
      if (!URL.canParse(options.href, "https://site.invalid")) {
        throw new Error(
          `cms.config sidebar: the href of "${key}", "${options.href}", is no valid URL.`,
        );
      }

      return { ...item, kind: "link", href: options.href };
    }

    const file = async (option: "component" | "handler", path: string) => {
      const found = await existingFile(resolve, path, configPath);

      if (!found) {
        throw new Error(`cms.config sidebar: the ${option} of "${key}", "${path}", names no file.`);
      }

      return found;
    };

    if (options.handler) {
      handlers.push(file("handler", options.handler).then((path) => [key, path] as const));
    }

    pages.push(file("component", options.component).then((path) => [key, path] as const));

    return { ...item, kind: "page" };
  });

  const [files, routes] = await Promise.all([Promise.all(pages), Promise.all(handlers)]);

  return {
    sidebar,
    pages: Object.fromEntries(files),
    handlers: Object.fromEntries(routes),
  };
}
