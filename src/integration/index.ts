import type { AstroConfig, AstroIntegration, AstroIntegrationLogger, HookParameters } from "astro";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@astrojs/react";
import { join, resolve } from "pathe";
import { defaultClientConditions, loadEnv } from "vite";
import type { CmsServerConfig } from "@/integration/types";
import type { CmsConfig } from "@/integration/config-schema";
import { ADMIN_PATTERN, API_CALLBACK, API_PATTERN, LICENSES_PATH } from "@/shared/auth";
import { cmsPath } from "@/shared/url";
import { parseConfig } from "@/integration/parse-config";
import { cmsVitePlugin } from "@/integration/vite-plugin";
import { cmsDevPlugin } from "@/integration/dev-api";
import { licensesPlugin } from "@/integration/licenses";
import { loadConfigs, serverCollections } from "@/integration/load-config";
import { findConfig } from "@/integration/config-files";
import { secretsSchema } from "@/integration/env-schema";
import type { Features } from "@/integration/features";
import { checkContent, missingFixedEntries, type ContentCheck } from "@/integration/check-content";
import { checkImageOutput } from "@/integration/check-image-output";
import { addDevMediaPlugin, devMediaRewrite } from "@/integration/dev-media";
import { contentEntries } from "@/integration/content-files";
import { bodyGuard } from "@/integration/markdown-processor";
import {
  componentModules,
  componentTypes,
  moduleType,
  standaloneModules,
  writeModules,
} from "@/integration/codegen";
import type { ComponentSchemaMap } from "@/shared/field-schema";
import { THUMBNAILS_PATH, type ClientMediaConfig } from "@/shared/media";
import type { CollectionManifest } from "@/shared/types";
import { unexposable } from "@/shared/tools/exposable";
import {
  hostFileLimit,
  mediaRemotePattern,
  resolveClientConfig,
  resolveContentI18n,
  resolveServerConfig,
} from "@/integration/resolve-config";
import { fetchLfsObjects } from "@/integration/lfs-objects";
import { createThumbnails, thumbnailsPlugin } from "@/integration/thumbnails";
import { LFS_TOKEN_ENV } from "@/server/lfs";

export type {
  AiConfig,
  AiLimits,
  CmsConfig,
  ImageOptimizationConfig,
  DeploymentsConfig,
  SessionConfig,
  StorageConfig,
  WebmcpConfig,
  MediaConfig,
  RepoMediaConfig,
  S3MediaConfig,
  SupportedLocale,
} from "@/integration/config-schema";
export type { ContentI18n } from "@/shared/i18n";
export type {
  CollectionOptions,
  CollectionSort,
  ComponentDefinition,
  ChildrenConfig,
  SchemaHelpers,
} from "@/config";

// The module the package's watch build rewrites on every server rebuild.
const INTEGRATION_PATH = fileURLToPath(import.meta.url);

/** The names as a TypeScript union of string literals, `never` for none. */
const typeUnion = (names: string[]) =>
  names.map((name) => JSON.stringify(name)).join(" | ") || "never";

/** Narrows the media, collection and icon types to the site. */
function registryTypes(s3: boolean, collections: string[], client: string): string {
  return `declare module "astronaut-cms/images" {
  interface MediaRegistry {
    s3: ${s3};
  }
}

declare module "astronaut-cms/config" {
  interface CollectionRegistry {
    name: ${typeUnion(collections)};
  }
  interface IconRegistry {
    client: ${client};
  }
}

export {};
`;
}

/** The integration, carrying its config so the `astronaut-cms` CLI can read it from `astro.config`. */
export interface CmsIntegration extends AstroIntegration {
  config: CmsConfig;
}

type SetupHook = HookParameters<"astro:config:setup">;

const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");

/**
 * Fails a build on content the admin would refuse to save. Returns the library
 * files a build bundles and the files of the entries, null in dev, which globs the library.
 */
async function reportContent(
  command: SetupHook["command"],
  rootDir: string,
  collections: CollectionManifest,
  components: ComponentSchemaMap,
  media: ClientMediaConfig,
  logger: AstroIntegrationLogger,
): Promise<{ referenced: ContentCheck["referenced"]; files: string[] } | null> {
  if (command !== "build" && command !== "dev") return null;

  const {
    entries,
    problems: unreadable,
    unreadable: files,
  } = contentEntries(rootDir, collections, components);
  const missing = missingFixedEntries(collections, entries, files);
  const check = await checkContent(entries, rootDir, media);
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

  if (command !== "build") return null;

  return { referenced: check.referenced, files: entries.map(({ file }) => join(rootDir, file)) };
}

/** A gateway rejects a whole request over one tool name outside its alphabet, so one bad collection would take the assistant down. */
function warnUnexposable(collections: CollectionManifest, logger: AstroIntegrationLogger): void {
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

/** Where the admin is served, and what its OAuth app has to name. */
function logAdminInfo(
  logger: AstroIntegrationLogger,
  server: CmsServerConfig,
  features: Features,
  { adapter, security }: Pick<AstroConfig, "adapter" | "security">,
  shipped: boolean,
): void {
  const { storage, adminOrigin = "" } = server;

  logger.info(`Admin panel will be available at ${adminOrigin}${cmsPath(server)}`);

  if (storage.type !== "local") {
    const callback = cmsPath(server, API_CALLBACK);

    logger.info(`OAuth callback${adminOrigin ? "" : " path"}: ${adminOrigin}${callback}`);
  }

  if (features.assistant) logger.info("AI assistant enabled");

  if (shipped && adapter?.name === "@astrojs/node" && !security.allowedDomains.length) {
    logger.warn("The Node adapter needs the admin hostname in Astro security.allowedDomains.");
  }
}

export default function cms(config: CmsConfig = {}): CmsIntegration {
  // What the dev server restarts on, set up with the config.
  let watched: string[] = [];
  // Written once the config is set up, injected once astro allows it.
  let injectedTypes: { filename: string; content: string }[] = [];
  let checkImages: ((output: string) => Promise<void>) | undefined;
  let standaloneRoutes: string[] | undefined;
  let guard: ReturnType<typeof bodyGuard> | undefined;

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
        // What a host keeps between builds.
        const cacheDir = fileURLToPath(new URL("astronaut-cms/", astroConfig.cacheDir));

        // `astro dev` edits the working tree rather than the configured backends, so
        // running the admin needs neither OAuth credentials nor the production bucket.
        const configuredStorage = config.storage?.type ?? "local";
        const dev = command === "dev";
        const build = command === "build";
        const devStorage =
          dev && (config.localStorageInDev ?? true) && configuredStorage !== "local";
        const options = parseConfig(config, { rootDir, site: astroConfig.site, dev, devStorage });
        const admin = options.admin ?? (configuredStorage === "local" ? "disabled" : "integrated");
        const routesEnabled = dev || admin !== "disabled";
        const shipped = build && routesEnabled;
        const served = dev || shipped;
        const { repo, s3 } = options.media;
        const publicThumbnails = shipped && repo.publicThumbnails;

        checkImages = repo.failOnOriginalImages
          ? (output) =>
              checkImageOutput(
                join(rootDir, repo.directory),
                output,
                publicThumbnails ? join(output, options.mountPoint, THUMBNAILS_PATH) : undefined,
              )
          : undefined;

        // Local storage has no sign-in and runs in Node only, so no build ships its admin.
        if (shipped && options.storage.type === "local") {
          throw new Error(
            'astronaut-cms: Deploying the admin requires Git storage. Configure a Git backend or set admin: "disabled".',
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

        // Before anything below reads content or media, which a pointer would stand in for.
        // Only a build, since a checkout someone works in is theirs to `git lfs pull`.
        if (build) {
          const outDir = resolve(fileURLToPath(astroConfig.outDir));
          // As the CLI reads it, so a token in `.env` counts.
          const token = loadEnv("production", rootDir, LFS_TOKEN_ENV)[LFS_TOKEN_ENV];
          const fetched = await fetchLfsObjects(rootDir, outDir, cacheDir, options.storage, token);

          if (fetched > 0) logger.info(`Fetched ${fetched} Git LFS files the checkout lacked`);
        }

        const adapter = astroConfig.adapter?.name;
        const hostLimit = hostFileLimit(adapter);

        if (shipped && hostLimit && repo.maxFileSize && repo.maxFileSize > hostLimit) {
          logger.warn(
            `media.repo.maxFileSize allows ${repo.maxFileSize} bytes, but the host of ${adapter} only takes ${hostLimit} by default. It refuses larger uploads unless it is set up for them.`,
          );
        }

        // `parseConfig` has checked that a configured file exists.
        const userConfigPath = options.config
          ? resolve(rootDir, options.config)
          : findConfig(srcDir, "cms.config");

        logger.info(
          userConfigPath
            ? `Using CMS config at ${userConfigPath}`
            : "No cms.config found, using defaults",
        );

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
        const { collections, components, componentFiles, ui, handlers, dependencies } = manifest;

        // A wrapper per component applies its schema defaults, which MDX would
        // otherwise hand it as written, and `astronaut-cms:components` maps them all.
        const generated = createCodegenDir();
        const codegenDir = fileURLToPath(generated);

        writeModules(
          join(codegenDir, "components"),
          componentModules(userConfigPath, componentFiles),
        );

        if (routesEnabled) {
          writeModules(join(codegenDir, "routes"), {
            // Astro resolves the script relative to the site, even for a linked CMS checkout.
            "admin.astro": readFileSync(
              new URL(import.meta.resolve("astronaut-cms/admin.astro")),
              "utf8",
            ),
            "endpoint.ts": 'export { GET, POST, PUT } from "astronaut-cms/endpoint";\n',
            "collections.js": serverModule,
          });
        }

        // An edit of either config or what it imports restarts the dev server, as does a
        // rebuild of the integration itself, which the server only sees in a linked checkout.
        watched = [...dependencies, INTEGRATION_PATH];

        for (const path of watched) addWatchFile(path);

        // What the admin and the rest of this hook both read.
        const clientConfig = resolveClientConfig(options, astroConfig, dev, manifest);

        if (clientConfig.contentI18n) {
          const { locales, defaultLocale } = clientConfig.contentI18n;

          logger.info(
            `Multilingual content enabled for locales ${locales.join(", ")} (default: ${defaultLocale})`,
          );
        }

        const content = await reportContent(
          command,
          rootDir,
          collections,
          components,
          clientConfig.media,
          logger,
        );
        guard = content ? bodyGuard(content.files, components) : undefined;

        if (options.ai?.enabled && !clientConfig.ai) {
          logger.warn(
            "The AI assistant is off in `astro dev`, set ai.gateway.accountId to use it.",
          );
        }

        const features: Features = {
          assistant: clientConfig.ai != null,
          webmcp: options.webmcp?.enabled ?? false,
        };

        // Only worth saying where something would read it.
        if (Object.values(features).includes(true)) {
          warnUnexposable(collections, logger);
        }

        // Only a served admin signs in to the backend, so only it needs the client id.
        const serverConfig = served
          ? resolveServerConfig(options, rootDir, astroConfig, dev)
          : null;

        const thumbnails = publicThumbnails
          ? await createThumbnails(rootDir, clientConfig.media.repo, cacheDir, logger)
          : new Map<string, string>();

        // Route patterns are relative to `base`, the CMS's own URLs include it.
        const { mountPoint } = options;
        const routes = [
          {
            pattern: join("/", mountPoint, ADMIN_PATTERN),
            entrypoint: join(codegenDir, "routes/admin.astro"),
          },
          {
            pattern: join("/", mountPoint, API_PATTERN),
            entrypoint: join(codegenDir, "routes/endpoint.ts"),
          },
        ];
        standaloneRoutes =
          build && admin === "standalone" ? routes.map(({ pattern }) => pattern) : undefined;

        const standaloneSrc = new URL("standalone/", generated);

        if (standaloneRoutes) {
          writeModules(fileURLToPath(standaloneSrc), standaloneModules(srcDir));
        }

        // The working tree is only reachable from Node, so `astro dev` answers the
        // API itself there, whatever runtime the adapter renders in.
        const devApi = dev && serverConfig?.storage.type === "local";

        injectedTypes = [
          {
            filename: "types.d.ts",
            content: registryTypes(
              s3 != null,
              Object.keys(collections),
              ui.clientPath ? moduleType(codegenDir, ui.clientPath) : "{}",
            ),
          },
          {
            filename: "components.d.ts",
            content: componentTypes(codegenDir, userConfigPath, Object.keys(componentFiles)),
          },
        ];

        // Dev renders the store's files from its dev directory, so only a build
        // reads `publicUrl`, and a markdown reference there is rewritten to them.
        if (dev && s3) {
          const rewrite = devMediaRewrite(clientConfig.media, rootDir, astroConfig.base);

          if (!addDevMediaPlugin(astroConfig.markdown.processor, rewrite)) {
            logger.warn(
              `The markdown processor "${astroConfig.markdown.processor.name}" is not one the CMS can extend, so a markdown image under media.s3.publicUrl renders from the bucket in dev.`,
            );
          }
        }

        // The admin mounts React itself, but needs the JSX transform and Fast Refresh
        // of @astrojs/react, which a site that renders no React of its own would lack.
        const hasReact = astroConfig.integrations.some(({ name }) => name === "@astrojs/react");

        updateConfig({
          // Isolate file routing and public assets after schema discovery.
          // The admin has no localized index page to redirect to.
          ...(standaloneRoutes && {
            srcDir: standaloneSrc,
            cacheDir: new URL("astronaut-cms/standalone/", astroConfig.cacheDir),
            publicDir: new URL("public/", generated),
            i18n: astroConfig.i18n && {
              routing: {
                prefixDefaultLocale: false,
                redirectToDefaultLocale: false,
                fallbackType: "redirect",
              },
            },
          }),
          ...(!hasReact && { integrations: [react()] }),
          ...(s3 &&
            !dev && {
              image: { remotePatterns: [mediaRemotePattern(s3.publicUrl)] },
            }),
          ...(serverConfig && { env: { schema: secretsSchema(options, serverConfig.ai) } }),
          vite: {
            // The installed package imports virtual modules that only Vite can resolve.
            ssr: { noExternal: ["astronaut-cms"] },
            plugins: [
              ...cmsVitePlugin({
                clientConfig,
                serverConfig,
                features,
                ui,
                siteMediaPath: manifest.siteMediaPath,
                handlers,
                configPath: userConfigPath,
                componentsEntry: join(codegenDir, "components/index.ts"),
                collectionsEntry: join(codegenDir, "routes/collections.js"),
                rootDir,
                referenced: content?.referenced ?? null,
                thumbnails,
              }),
              guard?.plugin,
              // A deployed admin distributes the packages it bundles, so their notices travel with it.
              licensesPlugin(join(mountPoint, LICENSES_PATH), astroConfig.base),
              publicThumbnails &&
                thumbnailsPlugin(cacheDir, new Set(thumbnails.values()), mountPoint),
              ...(devApi
                ? [
                    cmsDevPlugin(serverConfig.root, rootDir, clientConfig, {
                      builds: options.deployments.builds,
                      cacheDir: fileURLToPath(astroConfig.cacheDir),
                    }),
                  ]
                : []),
            ],
            // Pre-bundled, an entry would be a copy of what a site's pages share with it.
            // Astro's client scan skips the public client module, whose dependencies would be
            // optimized late, and the reload that follows 504s modules already served.
            optimizeDeps: {
              exclude: ["astronaut-cms"],
              include: ["astro/zod", "astronaut-cms > lucide-react"],
              ...(ui.clientPath && { entries: [ui.clientPath] }),
            },
            // Public hooks and custom pages share the admin's chunks.
            environments: {
              client: {
                resolve: { conditions: [...defaultClientConditions, "astronaut-cms-admin"] },
              },
            },
          },
        });

        // Without an admin, the build needs no adapter and stays static.
        if (!routesEnabled) {
          logger.info(`Admin panel disabled for "${command}" (only available via "astro dev")`);

          return;
        }

        // The admin page and the API render on demand, which needs an adapter in a build.
        if (build && !astroConfig.adapter) {
          throw new Error(
            "astronaut-cms needs an SSR adapter: the CMS holds the repository session on the server, so its API routes have to render on demand. Add one (e.g. @astrojs/node, @astrojs/cloudflare, @astrojs/vercel, @astrojs/netlify) to astro.config.",
          );
        }

        for (const route of routes) injectRoute({ ...route, prerender: false });

        if (serverConfig) logAdminInfo(logger, serverConfig, features, astroConfig, shipped);
      },

      "astro:routes:resolved": ({ routes }) => {
        if (!standaloneRoutes) return;

        // Redirects and injected routes bypass file discovery.
        const expected = new Set(standaloneRoutes);

        for (const route of routes) {
          if (route.origin === "internal") continue;
          if (route.origin === "external" && expected.delete(route.pattern)) continue;

          throw new Error(
            `astronaut-cms: Unexpected route "${route.pattern}" in the standalone admin. Disable site redirects and integrations that add routes for this build.`,
          );
        }
      },

      "astro:config:done": async ({ config: { markdown }, injectTypes }) => {
        for (const types of injectedTypes) injectTypes(types);

        await guard?.install(markdown.processor);
      },

      "astro:build:done": async ({ dir }) => {
        await checkImages?.(fileURLToPath(dir));
      },

      // Some may lie outside the site's root, so the dev server has to be told to watch them.
      "astro:server:setup": ({ server }) => {
        server.watcher.add(watched);
      },
    },
  };
}
