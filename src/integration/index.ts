import type { AstroIntegration } from "astro";
import { fileURLToPath } from "node:url";
import { join, resolve } from "pathe";
import { defaultClientConditions, loadEnv } from "vite";
import type { CmsConfig } from "@/integration/config-schema";
import { ADMIN_PATTERN, API_CALLBACK, API_PATTERN, LICENSES_PATH } from "@/shared/auth";
import { conformPath, trimSlashes } from "@/shared/url";
import { parseConfig } from "@/integration/parse-config";
import { cmsVitePlugin } from "@/integration/vite-plugin";
import { cmsDevPlugin } from "@/integration/dev-api";
import { licensesPlugin } from "@/integration/licenses";
import { loadConfigs, serverCollections } from "@/integration/load-config";
import { findConfig } from "@/integration/config-files";
import { secretsSchema } from "@/integration/env-schema";
import { checkContent, missingFixedEntries, type ContentCheck } from "@/integration/check-content";
import { checkImageOutput } from "@/integration/check-image-output";
import { addDevMediaPlugin, devMediaRewrite } from "@/integration/dev-media";
import { contentEntries } from "@/integration/content-files";
import { componentModules, componentTypes, writeModules } from "@/integration/component-codegen";
import { unexposable } from "@/shared/tools/exposable";
import {
  resolveClientConfig,
  resolveContentI18n,
  resolveMediaServer,
  resolvePlatform,
  cmsRoot,
  resolveServerConfig,
} from "@/integration/resolve-config";
import { fetchLfsObjects } from "@/integration/lfs-objects";
import { LFS_TOKEN_ENV } from "@/server/lfs";

export type {
  CmsConfig,
  PlatformConfig,
  DeploymentsConfig,
  StorageConfig,
  MediaConfig,
  RepoMediaConfig,
  S3MediaConfig,
  S3EndpointMediaConfig,
  R2MediaConfig,
  SupportedLocale,
} from "@/integration/config-schema";
export type { ContentI18n } from "@/shared/i18n";
export {
  defineCollection,
  defineComponent,
  file,
  imagePath,
  libraryImage,
  localized,
} from "@/config";
export type {
  CollectionOptions,
  CollectionSort,
  ComponentDefinition,
  ChildrenConfig,
  SchemaHelpers,
} from "@/config";

// This module, which the package's watch build rewrites on every server rebuild.
const INTEGRATION_PATH = fileURLToPath(import.meta.url);

/**
 * Astro only optimizes a remote image whose host it was told to trust, and the
 * site already named that host as `publicUrl`, so it is authorized here rather
 * than asked for again in `image.remotePatterns`.
 */
function mediaRemotePattern(publicUrl: string) {
  const url = new URL(publicUrl);
  const pathname = trimSlashes(url.pathname);

  return {
    protocol: url.protocol.slice(0, -1),
    hostname: url.hostname,
    ...(pathname && { pathname: `/${pathname}/**` }),
  };
}

/** The names as a TypeScript union of string literals, `never` for none. */
const typeUnion = (names: string[]) =>
  names.map((name) => JSON.stringify(name)).join(" | ") || "never";

/**
 * Narrows `resolveImage` to the libraries the site configures, so the call
 * sites of a site without an object store never handle a URL they cannot receive,
 * and names the collections `cms.config` may point to.
 */
function registryTypes(s3: boolean, collections: string[]): string {
  return `declare module "astronaut-cms/images" {
  interface MediaRegistry {
    s3: ${s3};
  }
}

declare module "astronaut-cms/config" {
  interface CollectionRegistry {
    name: ${typeUnion(collections)};
  }
}

export {};
`;
}

/** The integration, carrying its config so the `astronaut-cms` CLI can read it from `astro.config`. */
export interface CmsIntegration extends AstroIntegration {
  config: CmsConfig;
}

export default function cms(config: CmsConfig = {}): CmsIntegration {
  // What the dev server restarts on, set up with the config.
  let watched: string[] = [];
  // Written once the config is set up, injected once astro allows it.
  let injectedTypes: { filename: string; content: string }[] = [];
  let imageDirectory: string | undefined;

  return {
    name: "astronaut-cms",
    config,
    hooks: {
      "astro:config:setup": async ({
        config: astroConfig,
        command,
        injectRoute,
        updateConfig,
        addWatchFile,
        createCodegenDir,
        logger,
      }) => {
        const rootDir = fileURLToPath(astroConfig.root);
        const srcDir = fileURLToPath(astroConfig.srcDir);

        // `astro dev` edits the working tree rather than the configured backends, so
        // running the admin needs neither OAuth credentials nor the production bucket.
        const configuredStorage = config.storage?.type ?? "local";
        const dev = command === "dev";
        const devStorage =
          dev && (config.localStorageInDev ?? true) && configuredStorage !== "local";
        const options = parseConfig(config, { rootDir, site: astroConfig.site, dev, devStorage });
        const { repo, s3 } = options.media;
        imageDirectory = repo.failOnOriginalImages ? join(rootDir, repo.directory) : undefined;
        const admin = options.admin ?? options.storage.type !== "local";
        const served = dev || (command === "build" && admin);

        // Local storage has no sign-in and runs in Node only, so no build ships its admin.
        if (command === "build" && admin && options.storage.type === "local") {
          throw new Error(
            "astronaut-cms: 'admin' needs a Git backend, local storage only serves the admin in \"astro dev\". Configure 'storage' or set 'admin: false'.",
          );
        }

        if (devStorage) {
          logger.info(
            `Using local storage for "astro dev" (configured "${configuredStorage}" backend will be used in build)`,
          );
        }

        if (dev && s3) {
          logger.info(
            `Object-store library served from "${s3.devDirectory}" for "astro dev" (the bucket is used in build). Sync it with "astronaut-cms media pull" and "push".`,
          );
        }

        // Nothing reaches the store in dev, so the route never holds its credential there.
        const mediaServer = dev ? null : resolveMediaServer(options.media);

        // Before anything below reads content or media, which a pointer would stand in for.
        // Only a build, since a checkout someone works in is theirs to `git lfs pull`.
        if (command === "build") {
          const outDir = resolve(fileURLToPath(astroConfig.outDir));
          // As the CLI reads it, so a token in `.env` counts.
          const token = loadEnv("production", rootDir, LFS_TOKEN_ENV)[LFS_TOKEN_ENV];
          const { fetched, skipped } = await fetchLfsObjects(rootDir, outDir, options, token);

          if (fetched > 0) logger.info(`Fetched ${fetched} Git LFS files the checkout lacked`);

          if (skipped > 0) {
            logger.warn(
              `Left ${skipped} Git LFS pointers whose objects failed to download, as lfs.skipDownloadErrors allows`,
            );
          }
        }

        // Dev holds uploads to the same limits, so what it accepts also deploys.
        const platform = resolvePlatform(options, astroConfig.adapter?.name);

        // Resolve CMS config path
        let userConfigPath: string | null = null;
        if (options.config) {
          userConfigPath = resolve(rootDir, options.config);
          logger.info(`Using CMS config at ${userConfigPath}`);
        } else {
          userConfigPath = findConfig(srcDir, "cms.config");
          if (userConfigPath) {
            logger.info(`Found CMS config at ${userConfigPath}`);
          } else {
            logger.info("No cms.config found, using defaults");
          }
        }

        // Auto-discover and load content.config.{ts,mts,js,mjs}
        const contentConfigPath = findConfig(srcDir, "content.config");

        if (contentConfigPath) {
          logger.info(`Found content config at ${contentConfigPath}`);
        } else {
          logger.warn("No content.config found, collections will be empty");
        }

        // Read once, for the check below and the components the server validates against.
        const [manifest, serverModule] = await Promise.all([
          loadConfigs(
            rootDir,
            { content: contentConfigPath, cms: userConfigPath },
            resolveContentI18n(options, astroConfig.i18n),
            (message) => logger.warn(message),
          ),
          contentConfigPath && served
            ? serverCollections(rootDir, contentConfigPath)
            : "export const collections = {};",
        ]);
        const { collections, components, componentFiles, pages, dependencies } = manifest;

        // A wrapper per component applies its schema defaults, which MDX would
        // otherwise hand it as written, and `astronaut-cms:components` maps them all.
        const codegenDir = fileURLToPath(createCodegenDir());

        writeModules(
          join(codegenDir, "components"),
          componentModules(userConfigPath, componentFiles),
        );
        // Astro imports a route by its file, which skips the dependencies Vite
        // prebundled, so a runtime without CommonJS, such as workerd, could not
        // run the API. This route imports it by name, and so prebundled.
        writeModules(join(codegenDir, "routes"), {
          "endpoint.ts": 'export { GET, POST, PUT } from "astronaut-cms/endpoint";\n',
          "collections.js": serverModule,
        });

        // The integration reads both configs and what they import at startup, so an
        // edit restarts the dev server. So does a rebuild of the integration itself,
        // which only a linked checkout sees, since the dev server watches nothing
        // below `node_modules`.
        watched = [...dependencies, INTEGRATION_PATH];

        for (const path of watched) addWatchFile(path);

        // What the admin and the rest of this hook both read.
        const clientConfig = resolveClientConfig(options, astroConfig, dev, collections, platform);
        if (clientConfig.contentI18n) {
          const { locales, defaultLocale } = clientConfig.contentI18n;
          logger.info(
            `Multilingual content enabled for locales ${locales.join(", ")} (default: ${defaultLocale})`,
          );
        }
        // The library files a build bundles, those content references. Dev globs
        // every one, so a fresh upload resolves without a restart.
        let referenced: ContentCheck["referenced"] | null = null;

        if (command === "build" || command === "dev") {
          const { entries, problems: unreadable } = contentEntries(
            rootDir,
            collections,
            components,
          );
          const missing = missingFixedEntries(collections, entries);
          const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");
          const check = await checkContent(entries, rootDir, clientConfig.media);

          if (command === "build") referenced = check.referenced;

          // Content the admin would refuse to save fails a build, where whoever
          // committed it sees it, rather than surfacing later at an editor's save.
          const problems = [...unreadable, ...check.problems, ...missing.required];

          if (missing.translations.length > 0) {
            logger.warn(
              `Untranslated singletons, shown in the default language:\n${list(missing.translations)}`,
            );
          }

          if (problems.length > 0) {
            const report = `Content the CMS cannot save:\n${list(problems)}`;

            if (command === "build") throw new Error(`astronaut-cms: ${report}`);

            logger.warn(report);
          }
        }

        // Only worth saying where something would read it. The tools a
        // collection gets are named after it, and both an AI gateway and
        // `registerTool` refuse a name outside their alphabet, a gateway by
        // rejecting the whole request, so one bad collection would otherwise
        // take the assistant down with a message nobody can act on.
        if (options.ai?.enabled || options.webmcp?.enabled) {
          for (const [name, col] of Object.entries(collections)) {
            // A source collection gets no entry tools, its file is read and written as text.
            if (col.loaderType === "source") continue;

            const reason = unexposable(name, col);

            if (reason) {
              logger.warn(
                `Collection "${name}" cannot be edited by the assistant or a browser agent, and is left out of their tools (reading it still works): ${reason}`,
              );
            }
          }
        }

        // Only a served admin signs in to the backend, so only it needs the client id.
        const serverConfig = served
          ? resolveServerConfig(
              options,
              rootDir,
              mediaServer,
              astroConfig.base,
              astroConfig.trailingSlash,
              dev,
            )
          : null;
        // Route patterns are relative to `base`, the CMS's own URLs start at its root, which includes it.
        const { mountPoint } = options;
        const adminPattern = join(mountPoint, ADMIN_PATTERN);
        const apiPattern = join(mountPoint, API_PATTERN);
        const root = cmsRoot(astroConfig.base, mountPoint);

        // The working tree is only reachable from Node, so `astro dev` answers the
        // API itself there, whatever runtime the adapter renders in.
        const devApi = dev && serverConfig?.storage.type === "local";

        const { s3: s3Library } = clientConfig.media;

        injectedTypes = [
          {
            filename: "types.d.ts",
            content: registryTypes(s3Library != null, Object.keys(collections)),
          },
          {
            filename: "components.d.ts",
            content: componentTypes(codegenDir, userConfigPath, Object.keys(componentFiles)),
          },
        ];

        // Dev renders the store's files from its dev directory, so only a build
        // reads `publicUrl`, and a markdown reference there is rewritten to them.
        if (dev && s3Library) {
          const rewrite = devMediaRewrite(clientConfig.media, rootDir, astroConfig.base);

          if (!addDevMediaPlugin(astroConfig.markdown.processor, rewrite)) {
            logger.warn(
              `The markdown processor "${astroConfig.markdown.processor.name}" is not one the CMS can extend, so a markdown image under media.s3.publicUrl renders from the bucket in dev.`,
            );
          }
        }

        updateConfig({
          ...(s3Library &&
            !dev && {
              image: { remotePatterns: [mediaRemotePattern(s3Library.publicUrl)] },
            }),
          env: { schema: secretsSchema(options) },
          vite: {
            plugins: [
              ...cmsVitePlugin({
                clientConfig,
                serverConfig,
                userConfigPath,
                components,
                componentsEntry: join(codegenDir, "components/index.ts"),
                collectionsEntry: join(codegenDir, "routes/collections.js"),
                pages,
                rootDir,
                referenced,
              }),
              // A deployed admin distributes the packages it bundles, so their notices travel with it.
              licensesPlugin(join(mountPoint, LICENSES_PATH), astroConfig.base),
              ...(devApi ? [cmsDevPlugin(root)] : []),
            ],
            // Every entry ships bundled already, and a site's editors import the
            // admin's primitives, which have to be its own module instances.
            // Pre-bundled, an entry would be a copy of what it shares.
            // The admin imports the CMS config, which Astro's client scan skips
            // as a `.ts` file. Its dependencies would then be optimized late,
            // and the reload that follows 504s modules already served.
            optimizeDeps: {
              exclude: ["astronaut-cms"],
              ...(userConfigPath && { entries: [userConfigPath] }),
            },
            // `cms.config` loads `astronaut-cms/config` and `astronaut-cms/internal`
            // in the browser as builds of the admin's, sharing its chunks.
            environments: {
              client: {
                resolve: { conditions: [...defaultClientConditions, "astronaut-cms-admin"] },
              },
            },
          },
        });

        // Without an admin, the build needs no adapter and stays static.
        if (command !== "dev" && !admin) {
          logger.info(`Admin panel disabled for "${command}" (only available via "astro dev")`);

          return;
        }

        // Everything the admin does is a server request now, so the admin page
        // and the API are rendered on demand together. An adapter is what makes
        // that possible, `astro dev` renders on demand regardless, which is why
        // this is a warning there and an error in a build.
        if (command === "build" && !astroConfig.adapter) {
          throw new Error(
            "astronaut-cms needs an SSR adapter: the CMS holds the repository session on the server, so its API routes have to render on demand. Add one (e.g. @astrojs/node, @astrojs/cloudflare, @astrojs/vercel, @astrojs/netlify) to astro.config.",
          );
        }

        // The more specific API route wins over the admin's catch-all.
        injectRoute({
          pattern: adminPattern,
          entrypoint: "astronaut-cms/admin.astro",
          prerender: false,
        });
        injectRoute({
          pattern: apiPattern,
          entrypoint: join(codegenDir, "routes/endpoint.ts"),
          prerender: false,
        });

        logger.info(
          `Admin panel will be available at ${conformPath(root, astroConfig.trailingSlash)}`,
        );

        // What the OAuth app has to name, spelled the way this site's routes
        // answer, since a provider matches the redirect URI exactly. Only the
        // path, since the origin is whichever host serves the admin.
        if (serverConfig && serverConfig.storage.type !== "local") {
          const callback = conformPath(join(root, API_CALLBACK), astroConfig.trailingSlash);

          logger.info(`OAuth callback path: ${callback} on the host that serves the admin`);
        }

        if (options.ai?.enabled) logger.info("AI assistant enabled");
      },

      "astro:config:done": ({ injectTypes }) => {
        for (const types of injectedTypes) injectTypes(types);
      },

      "astro:build:done": async ({ dir }) => {
        if (imageDirectory) await checkImageOutput(imageDirectory, fileURLToPath(dir));
      },

      // Some may lie outside the site's root, so the dev server has to be told to watch them.
      "astro:server:setup": ({ server }) => {
        server.watcher.add(watched);
      },
    },
  };
}
