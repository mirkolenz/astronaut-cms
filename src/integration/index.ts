import type { AstroIntegration } from "astro";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "pathe";
import type { CmsConfig } from "@/integration/types";
import { ADMIN_PATTERN, API_CALLBACK, API_PATTERN, LICENSES_PATH } from "@/shared/auth";
import { gatewayAddress } from "@/shared/ai";
import { trimSlashes } from "@/shared/url";
import { mediaOriginError, megabytes } from "@/shared/media";
import { cmsVitePlugin } from "@/integration/vite-plugin";
import { cmsDevPlugin } from "@/integration/dev-middleware";
import { licensesPlugin } from "@/integration/licenses";
import { loadConfigs } from "@/integration/load-config";
import { findConfig } from "@/integration/config-files";
import { secretsSchema } from "@/integration/env-schema";
import { checkContent, missingSingletons } from "@/integration/check-content";
import { addDevMediaPlugin, devMediaRewrite } from "@/integration/dev-media";
import { mediaGraph, type MediaGraph } from "@/integration/media-graph";
import { contentEntries } from "@/integration/content-files";
import { componentModules, componentTypes, writeModules } from "@/integration/component-codegen";
import { unexposable } from "@/shared/tools/exposable";
import {
  isByok,
  resolveClientConfig,
  resolveContentI18n,
  resolveMediaServer,
  resolveMountPoint,
  resolvePlatform,
  resolveServerConfig,
  s3DevDirectory,
  storageType,
} from "@/integration/resolve-config";
import { fetchLfsObjects } from "@/integration/lfs-objects";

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
} from "@/integration/types";
export type { ContentI18n } from "@/shared/i18n";
export { defineCollection, defineComponent, file, libraryImage, localized } from "@/config";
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

/**
 * Refuses a library on the origin of `site`, where the admin usually runs, see
 * {@link mediaOriginError}. The server checks the origin the admin really runs on.
 */
function validateMediaOrigin(publicUrl: string, site: string | undefined): void {
  const error = site && mediaOriginError(publicUrl, new URL(site).origin);

  if (error) throw new Error(error);
}

// The oldest Node the server code runs on, as `engines` declares it. It uses
// `Uint8Array#toHex` and `#toBase64`, which older versions lack, and npm only
// warns about `engines`, so the mismatch would otherwise surface as a TypeError
// on the first entry the admin loads.
const MIN_NODE_MAJOR = 26;

function validateNode(): void {
  const major = Number.parseInt(process.versions.node, 10);

  if (major >= MIN_NODE_MAJOR) return;

  throw new Error(
    `astronaut-cms: Node.js ${MIN_NODE_MAJOR} or newer is required, found ${process.versions.node}.`,
  );
}

/** What an enabled assistant has to declare before any of it is resolved. */
function validateAi(config: CmsConfig): void {
  if (!config.ai?.enabled) return;

  if (!config.ai.models?.length) {
    throw new Error("AI assistant: 'models' must list at least one gateway model id.");
  }

  if (!config.ai.gateway) {
    throw new Error("AI assistant: 'gateway' is required (e.g. { type: \"netlify\" }).");
  }

  // The editor's key goes straight to the gateway, so its address has to be
  // known at build time and the gateway has to answer a browser.
  if (isByok(config) && !gatewayAddress(config.ai.gateway)?.byok) {
    throw new Error(
      `AI assistant: credentials: "byok" needs a gateway a browser can call with the editor's key ("cloudflare" or "custom"), not "${config.ai.gateway.type}".`,
    );
  }
}

/** Everything an object-store library has to declare before it can be reached. */
function validateS3(config: CmsConfig, site: string | undefined): void {
  const s3 = config.media?.s3;

  if (!s3) return;

  if (!s3.bucket) throw new Error("media.s3: 'bucket' is required.");

  if (!s3.publicUrl) {
    throw new Error(
      "media.s3: 'publicUrl' is required, the base the library's keys are served under (e.g. 'https://cdn.example.com').",
    );
  }

  validateMediaOrigin(s3.publicUrl, site);

  if (s3.provider === "r2") {
    if (!s3.accountId)
      throw new Error("media.s3: 'accountId' is required for R2, for the S3 API endpoint.");
  } else if (!s3.endpoint) {
    throw new Error(
      "media.s3: 'endpoint' is required (e.g. 'https://s3.eu-central-1.amazonaws.com').",
    );
  }
}

/**
 * Narrows `resolveImage` to the libraries the site configures, so the call
 * sites of a site without an object store never handle a URL they cannot receive,
 * and names the collections `cms.config` may point to.
 */
function registryTypes(s3: boolean, collections: string[]): string {
  return `declare module "astronaut-cms/assets" {
  interface MediaRegistry {
    s3: ${s3};
  }
}

declare module "astronaut-cms/config" {
  interface CollectionRegistry {
    name: ${collections.map((name) => JSON.stringify(name)).join(" | ") || "never"};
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
  let graph: MediaGraph | null = null;
  // Written once the config is set up, injected once astro allows it.
  let injectedTypes: { filename: string; content: string }[] = [];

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
        validateNode();

        const rootDir = fileURLToPath(astroConfig.root);

        // `astro dev` edits the working tree rather than the configured backends, so
        // running the admin needs neither OAuth credentials nor the production bucket.
        const configuredStorage = storageType(config);
        const s3 = config.media?.s3;
        const dev = command === "dev";
        const devStorage =
          dev && (config.localStorageInDev ?? true) && configuredStorage !== "local";

        // Dev keeps the object store in its dev directory and never reaches the
        // bucket. That directory is reached through the dev file API, which only
        // exists where content is edited locally too.
        if (dev && s3 && configuredStorage !== "local" && config.localStorageInDev === false) {
          throw new Error(
            'astronaut-cms: media.s3 keeps its files in media.s3.devDirectory during "astro dev", which needs local storage. Remove localStorageInDev: false.',
          );
        }

        const effectiveConfig: CmsConfig = {
          ...config,
          ...(devStorage && { storage: { type: "local" as const } }),
        };

        if (devStorage) {
          logger.info(
            `Using local storage for "astro dev" (configured "${config.storage?.type}" backend will be used in build)`,
          );
        }

        if (dev && s3) {
          logger.info(
            `Object-store library served from "${s3DevDirectory(s3)}" for "astro dev" (the bucket is used in build). Sync it with "astronaut-cms media pull" and "push".`,
          );
        }

        // Before anything reads the store: resolving it assumes a complete one,
        // and a field that is missing rather than wrong would otherwise surface
        // as a TypeError from deep inside the resolver.
        validateS3(effectiveConfig, astroConfig.site);
        validateAi(config);

        // Local storage has no sign-in and runs in Node only, so it is never deployed.
        const deployable = configuredStorage !== "local";
        const admin = config.admin ?? deployable;

        if (admin && !deployable) {
          throw new Error(
            "astronaut-cms: 'admin' needs a Git backend, local storage only serves the admin in \"astro dev\". Configure 'storage' or remove 'admin'.",
          );
        }

        // Validate the effective storage so the dev override skips OAuth-credential checks.
        const storage = effectiveConfig.storage;

        if (storage?.type === "github") {
          if (!storage.repo)
            throw new Error("GitHub storage: 'repo' is required (e.g., 'owner/repo').");
          if (!storage.clientId)
            throw new Error("GitHub storage: 'clientId' is the GitHub App's client id.");
        } else if (storage?.type === "gitlab") {
          if (!storage.project)
            throw new Error("GitLab storage: 'project' is required (e.g., 'group/project').");
          if (!storage.clientId)
            throw new Error("GitLab storage: 'clientId' is required for OAuth.");
        }

        // Nothing reaches the store in dev, so the route never holds its credential there.
        const mediaServer = dev ? null : resolveMediaServer(effectiveConfig);

        // Before anything below reads content or media, which a pointer would stand in for.
        if (command !== "preview") {
          const { fetched, skipped } = await fetchLfsObjects(rootDir, config);

          if (fetched > 0) logger.info(`Fetched ${fetched} Git LFS files the checkout lacked`);

          if (skipped > 0) {
            logger.warn(
              `Left ${skipped} Git LFS pointers whose objects failed to download, as lfs.skipdownloaderrors allows`,
            );
          }
        }

        // Dev holds uploads to the same limits, so what it accepts also deploys.
        const platform = resolvePlatform(config, astroConfig.adapter?.name);

        // Resolve CMS config path
        let userConfigPath: string | null = null;
        if (config.config) {
          userConfigPath = join(rootDir, config.config);
          if (!existsSync(userConfigPath)) {
            throw new Error(
              `CMS config file not found at "${userConfigPath}" (specified as "${config.config}")`,
            );
          }
          logger.info(`Using CMS config at ${userConfigPath}`);
        } else {
          userConfigPath = findConfig(rootDir, "src/cms.config");
          if (userConfigPath) {
            logger.info(`Found CMS config at ${userConfigPath}`);
          } else {
            logger.info("No cms.config found, using defaults");
          }
        }

        // Auto-discover and load content.config.{ts,mts,js,mjs}
        const contentConfigPath = findConfig(rootDir, "src/content.config");

        if (contentConfigPath) {
          logger.info(`Found content config at ${contentConfigPath}`);
        } else {
          logger.warn("No content.config found, collections will be empty");
        }

        // Read once, for the check below and the components the server validates against.
        const { collections, components, componentFiles, pages } = await loadConfigs(
          rootDir,
          { content: contentConfigPath, cms: userConfigPath },
          resolveContentI18n(config, astroConfig.i18n),
          (message) => logger.warn(message),
        );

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
        });

        // The integration reads both at startup, so an edit restarts the dev server.
        // So does a rebuild of the integration itself, which only a linked checkout
        // sees, since the dev server watches nothing below `node_modules`.
        for (const path of [contentConfigPath, userConfigPath, INTEGRATION_PATH]) {
          if (path) addWatchFile(path);
        }

        // Every default is applied once, here; `clientConfig` is what the admin
        // and the rest of this hook both read.
        const clientConfig = resolveClientConfig(
          effectiveConfig,
          astroConfig,
          dev,
          collections,
          platform,
        );
        if (clientConfig.contentI18n) {
          const { locales, defaultLocale } = clientConfig.contentI18n;
          logger.info(
            `Multilingual content enabled for locales ${locales.join(", ")} (default: ${defaultLocale})`,
          );
        }
        if (command === "build" || command === "dev") {
          const entries = contentEntries(rootDir, collections, components);
          const missing = missingSingletons(collections, entries);
          const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");

          // Content the admin would refuse to save fails a build, where whoever
          // committed it sees it, rather than surfacing later at an editor's save.
          const problems = [
            ...(await checkContent(entries, rootDir, clientConfig.media)),
            ...missing.required,
          ];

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
        if (effectiveConfig.ai?.enabled || effectiveConfig.webmcp?.enabled) {
          for (const [name, col] of Object.entries(collections)) {
            const reason = unexposable(name, col);

            if (reason) {
              logger.warn(
                `Collection "${name}" cannot be edited by the assistant or a browser agent, and is left out of their tools (reading it still works): ${reason}`,
              );
            }
          }
        }

        const serverConfig = resolveServerConfig(
          effectiveConfig,
          rootDir,
          mediaServer,
          astroConfig.base,
          astroConfig.trailingSlash,
        );
        // Route patterns are relative to `base`, the CMS's own URLs start at its root, which includes it.
        const mountPoint = resolveMountPoint(effectiveConfig);
        const adminPattern = join(mountPoint, ADMIN_PATTERN);
        const apiPattern = join(mountPoint, API_PATTERN);
        const { root } = serverConfig;

        // The working tree is only reachable from Node, so `astro dev` answers the
        // API itself there, whatever runtime the adapter renders in.
        const devApi = dev && serverConfig.storage.type === "local";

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
        graph = mediaGraph({
          rootDir,
          srcDir: fileURLToPath(astroConfig.srcDir),
          media: clientConfig.media,
          ignore: [adminPattern, apiPattern],
        });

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
          env: { schema: secretsSchema(config) },
          vite: {
            plugins: [
              ...cmsVitePlugin({
                clientConfig,
                serverConfig,
                userConfigPath,
                components,
                componentsEntry: join(codegenDir, "components/index.ts"),
                pages,
                rootDir,
              }),
              ...graph.plugins,
              // A deployed admin distributes the packages it bundles, so their notices travel with it.
              licensesPlugin(join(mountPoint, LICENSES_PATH), astroConfig.base),
              // The admin writes files the dev server watches; without this every
              // save reloads the page and wipes its state.
              ...(dev ? [cmsDevPlugin(root, devApi)] : []),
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
          },
        });

        // Without an admin, the build needs no adapter and stays static.
        if (command !== "dev" && !admin) {
          logger.info(`Admin panel disabled for "${command}" (only available via "astro dev")`);

          return;
        }

        // Everything the admin does is a server request now, so the admin page
        // and the API are rendered on demand together. An adapter is what makes
        // that possible; `astro dev` renders on demand regardless, which is why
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

        logger.info(`Admin panel will be available at ${root}`);

        // What the OAuth app has to name, spelled the way this site's routes
        // answer, since a provider matches the redirect URI exactly. Only the
        // path, since the origin is whichever host serves the admin.
        if (serverConfig.storage.type !== "local") {
          const callback = join(root, API_CALLBACK);

          logger.info(
            `OAuth callback path: ${astroConfig.trailingSlash === "always" ? `${callback}/` : callback} on the host that serves the admin`,
          );
        }

        if (config.ai?.enabled) {
          logger.info(
            `AI assistant enabled${isByok(effectiveConfig) ? " (each editor brings their own key)" : ""}`,
          );
        }
      },

      "astro:config:done": ({ injectTypes }) => {
        for (const types of injectedTypes) injectTypes(types);
      },

      // Outside the site's root, so the dev server has to be told to watch it.
      "astro:server:setup": ({ server }) => {
        server.watcher.add(INTEGRATION_PATH);
      },

      "astro:routes:resolved": ({ routes }) => graph?.setRoutes(routes),

      "astro:build:done": ({ dir, logger }) => {
        const clientDir = fileURLToPath(dir);

        const prune = config.media?.repo?.prune;

        if (!graph || prune === false) return;

        const removed = graph.prune(clientDir, prune === true);

        if (!removed) {
          logger.info(
            `Kept media library files because on-demand code (${graph.onDemand.join(", ") || "server islands"}) may render them. Set media.repo.prune to true if it never does.`,
          );

          return;
        }

        if (removed.size === 0) return;

        const size = [...removed.values()].reduce((sum, bytes) => sum + bytes, 0);

        logger.info(
          `Removed ${removed.size} media library files no delivered file links (${megabytes(size)}).`,
        );
      },
    },
  };
}
