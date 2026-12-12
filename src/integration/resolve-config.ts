/**
 * The one place CMS defaults are applied, and the one place the config is split
 * in two: what the admin bundle may hold ({@link CmsClientConfig}) and what only
 * the injected route may ({@link CmsServerConfig}). Every consumer reads a
 * resolved config, so a default can never be restated (and drift) at a second
 * site, and nothing server-only can reach the browser by accident.
 */
import type { AstroConfig } from "astro";
import { join } from "pathe";
import { DEFAULT_MOUNT_POINT } from "@/shared/auth";
import type {
  AccessConfig,
  AccessVerifier,
  AiLimits,
  AiServerConfig,
  CmsClientConfig,
  CmsConfig,
  CmsServerConfig,
  MediaServerConfig,
  RepoMediaConfig,
  ResolvedImageOptimization,
  ResolvedPlatform,
  S3MediaConfig,
  ServerSessionConfig,
  ServerStorageConfig,
  SessionConfig,
  StorageConfig,
  StorageType,
} from "@/integration/types";
import {
  s3BaseUrl,
  type ClientLibrary,
  type ClientMediaConfig,
  type S3Target,
} from "@/shared/media";
import { trimSlashes } from "@/shared/url";
import type { ContentI18n } from "@/shared/i18n";
import {
  DEFAULT_AI_MAX_STEPS,
  gatewayAddress,
  type AiGateway,
  type GatewayEndpoint,
} from "@/shared/ai";
import { GITLAB_CLOUD, parseRepo } from "@/shared/repo";
import type { CollectionManifest } from "@/shared/types";

/** Where the CMS is mounted, relative to the site `base`, which Astro prepends to the injected routes. */
export const resolveMountPoint = (config: CmsConfig): string =>
  config.mountPoint ?? DEFAULT_MOUNT_POINT;
const DEFAULT_MEDIA_DIRECTORY = "src/assets";
const DEFAULT_S3_DEV_DIRECTORY = ".astronaut-cms/s3";
const DEFAULT_S3_CACHE_CONTROL = "public, max-age=3600";

/**
 * Largest file a library takes unless it sets its own limit, the largest static
 * asset Cloudflare deploys. Every library shares it, so a dev run, whose object
 * store uploads pass through the CMS route too, refuses exactly what the build
 * does.
 */
const DEFAULT_MAX_FILE_SIZE = 25 * 1024 * 1024;

const UNLIMITED: ResolvedPlatform = { maxRequestSize: null, maxAssetSize: null };

/** What Vercel and Netlify accept of a request body. */
const SERVERLESS_REQUEST_SIZE = 4_500_000;

/** What each host accepts, by the adapter that deploys to it. */
const PLATFORM_LIMITS: Record<string, ResolvedPlatform> = {
  "@astrojs/vercel": { maxRequestSize: SERVERLESS_REQUEST_SIZE, maxAssetSize: null },
  // 6 MB, of which a binary body is base64-encoded and so gets three quarters.
  "@astrojs/netlify": { maxRequestSize: SERVERLESS_REQUEST_SIZE, maxAssetSize: null },
  // The request limit of the Free and Pro plans, and the size of a Workers static asset.
  "@astrojs/cloudflare": { maxRequestSize: 100_000_000, maxAssetSize: DEFAULT_MAX_FILE_SIZE },
};

/** The host's limits: what the adapter implies, each one overridable, `null` included. */
export function resolvePlatform(config: CmsConfig, adapter?: string): ResolvedPlatform {
  const detected = (adapter && PLATFORM_LIMITS[adapter]) || UNLIMITED;
  const { maxRequestSize, maxAssetSize } = config.platform ?? {};

  return {
    maxRequestSize: maxRequestSize === undefined ? detected.maxRequestSize : maxRequestSize,
    maxAssetSize: maxAssetSize === undefined ? detected.maxAssetSize : maxAssetSize,
  };
}

/**
 * Content languages, taken from the site's own `astro.config` `i18n` block so a
 * multilingual site needs no second declaration. A locale entry may be a bare
 * code or a `{ path, codes }` pair; the `path` is the URL (and therefore the
 * content directory) segment, which is what entry ids are built from.
 */
type AstroI18n = Pick<NonNullable<AstroConfig["i18n"]>, "locales" | "defaultLocale">;

type AstroLocale = AstroI18n["locales"][number];

/** The URL (and therefore content directory) segment of an astro locale entry. */
function localeSegment(locale: AstroLocale): string {
  return typeof locale === "string" ? locale : locale.path;
}

/**
 * Astro's `defaultLocale` names a *code*, while `locales` are addressed by their
 * `path`. For `{ path: "english", codes: ["en"] }` the two differ.
 * Entry ids are built from paths, so the default is mapped into the same
 * namespace before it is used as one.
 */
function localePath(code: string, astroI18n: AstroI18n | undefined): string {
  for (const locale of astroI18n?.locales ?? []) {
    if (typeof locale !== "string" && locale.codes.includes(code)) return locale.path;
  }

  return code;
}

export function resolveContentI18n(
  config: CmsConfig,
  astroI18n: AstroI18n | undefined,
): ContentI18n | null {
  if (config.i18n === false) return null;

  const locales = config.i18n?.locales ?? astroI18n?.locales.map(localeSegment);

  if (!locales?.length) return null;

  const inherited = astroI18n?.defaultLocale && localePath(astroI18n.defaultLocale, astroI18n);
  // Astro's own default is inherited too, so overridden locales have to include it or name another.
  const defaultLocale = config.i18n?.defaultLocale ?? inherited ?? locales[0];

  if (!defaultLocale) return null;

  if (!locales.includes(defaultLocale)) {
    throw new Error(
      `Content default locale "${defaultLocale}" is not in the configured locales, set 'i18n.defaultLocale' to one of them.`,
    );
  }

  return { locales, defaultLocale };
}

export const storageType = (config: CmsConfig): StorageType => config.storage?.type ?? "local";

type GitStorage = Exclude<StorageConfig, { type: "local" }>;

/** The Git backend, absent for local storage. */
const gitStorage = ({ storage }: CmsConfig): GitStorage | undefined =>
  storage?.type === "local" ? undefined : storage;

/** How a Git backend publishes, builds and reads the deployments of its branches. */
const branchOptions = (config: CmsConfig, storage: GitStorage) => ({
  publishMode: storage.publishMode ?? "direct",
  builds: config.deployments?.builds ?? "on-demand",
  deploymentStatus: config.deployments?.status,
});

export function resolveClientConfig(
  config: CmsConfig,
  astro: { i18n?: AstroI18n; site?: string },
  dev: boolean,
  collections: CollectionManifest,
  platform: ResolvedPlatform,
): CmsClientConfig {
  const type = storageType(config);
  const git = gitStorage(config);

  return {
    storageType: type,
    media: withHostLimits(resolveClientMedia(config, dev), platform),
    contact: config.contact ?? null,
    locale: config.locale ?? "en",
    contentI18n: resolveContentI18n(config, astro.i18n),
    // The working tree is already the live content: there is no draft branch to
    // merge in either direction or deploy, only changes to keep or throw away.
    deployments: git
      ? { preview: config.deployments?.preview ?? null, site: astro.site ?? null }
      : { preview: null, site: null },
    capabilities: {
      publish: git ? branchOptions(config, git).publishMode : null,
      update: git !== undefined,
    },
    ...(config.ai?.enabled &&
      config.ai.models?.length && {
        ai: {
          models: config.ai.models,
          maxSteps: maxSteps(config),
          // Present only when the editor brings the key: it is then the browser
          // that calls the gateway, so the browser has to know where it is.
          ...(isByok(config) && { byok: byokEndpoint(config.ai.gateway) }),
        },
      }),
    ...(config.webmcp?.enabled && {
      webmcp: { originTrialToken: config.webmcp.originTrialToken },
    }),
    collections,
  };
}

/**
 * Enough headroom for a print-quality master, low enough that a phone original
 * does not enter the library at 12 MP. The quality ladder is what makes
 * `maxFileSize` a threshold rather than a promise.
 */
const DEFAULT_IMAGE_OPTIMIZATION: ResolvedImageOptimization = {
  maxWidth: 2048,
  maxHeight: 2048,
  maxFileSize: 8 * 1024 * 1024,
  format: null,
  quality: 0.92,
  minQuality: 0.5,
};

/** What every library resolves alike. */
function resolveLibrary(library: RepoMediaConfig | S3MediaConfig | undefined): ClientLibrary {
  const optimize = library?.optimizeImages;

  return {
    label: library?.label ?? null,
    // Lower-cased once, so `isLibraryFile` never re-normalizes the list.
    extensions: library?.allowedExtensions?.map((ext) => ext.toLowerCase()) ?? null,
    minFileSize: library?.minFileSize ?? null,
    maxFileSize: library?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE,
    imageOptimization: optimize === false ? null : { ...DEFAULT_IMAGE_OPTIMIZATION, ...optimize },
  };
}

/**
 * The repository library held to the host's limits: its uploads pass through
 * the host and its files deploy with the site, so neither can be configured
 * away. An object store is subject to neither.
 */
function withHostLimits(media: ClientMediaConfig, platform: ResolvedPlatform): ClientMediaConfig {
  const hostLimit = Math.min(...Object.values(platform).filter((limit) => limit !== null));

  return {
    ...media,
    repo: { ...media.repo, maxFileSize: Math.min(media.repo.maxFileSize, hostLimit) },
  };
}

/** Where `astro dev` keeps an object store's files, relative to the project root. */
export const s3DevDirectory = (s3: S3MediaConfig): string =>
  trimSlashes(s3.devDirectory ?? DEFAULT_S3_DEV_DIRECTORY);

/**
 * Enough for the admin to address a file, and nothing an object store could be
 * reached with. A dev run keeps the store's bytes in its dev directory, but the
 * reference format is the store's either way, so it cannot differ between a
 * dev run and the build.
 */
export function resolveClientMedia(config: CmsConfig, dev: boolean): ClientMediaConfig {
  const { repo, s3 } = config.media ?? {};

  return {
    repo: {
      ...resolveLibrary(repo),
      directory: repo?.directory ?? DEFAULT_MEDIA_DIRECTORY,
    },
    s3: s3
      ? {
          ...resolveLibrary(s3),
          publicUrl: trimSlashes(s3.publicUrl),
          // Where every presigned upload goes, which the admin's CSP has to allow.
          storeOrigin: s3BaseUrl(storeS3(s3)).origin,
          ...(dev && { directory: s3DevDirectory(s3) }),
        }
      : null,
  };
}

/**
 * Server-only, imported by the injected route alone, so a bucket or endpoint
 * never reaches the client.
 */
export function resolveMediaServer(config: CmsConfig): MediaServerConfig | null {
  const s3 = config.media?.s3;

  if (!s3) return null;

  return {
    publicUrl: trimSlashes(s3.publicUrl),
    prefix: s3.prefix ? `${trimSlashes(s3.prefix)}/` : "",
    cacheControl: s3.cacheControl ?? DEFAULT_S3_CACHE_CONTROL,
    s3: storeS3(s3),
  };
}

/** The R2 preset is the S3 API with Cloudflare's endpoint filled in. */
function storeS3(s3: S3MediaConfig): S3Target {
  if (s3.provider === "r2") {
    return {
      endpoint: `https://${s3.accountId}.r2.cloudflarestorage.com`,
      pathStyle: true,
      bucket: s3.bucket,
    };
  }

  return {
    endpoint: trimSlashes(s3.endpoint),
    region: s3.region,
    pathStyle: s3.forcePathStyle ?? false,
    bucket: s3.bucket,
  };
}

export function resolveServerStorage(config: CmsConfig, rootDir: string): ServerStorageConfig {
  const storage = config.storage;

  if (storage?.type === "github") {
    const { owner, repo } = parseRepo(storage.repo);

    return {
      type: "github",
      owner,
      repo,
      branch: storage.branch ?? "main",
      clientId: storage.clientId,
      ...branchOptions(config, storage),
    };
  }

  if (storage?.type === "gitlab") {
    return {
      type: "gitlab",
      project: storage.project,
      branch: storage.branch ?? "main",
      instanceUrl: storage.instanceUrl ?? GITLAB_CLOUD,
      clientId: storage.clientId,
      scopes: storage.scopes ?? ["api"],
      ...branchOptions(config, storage),
    };
  }

  return { type: "local", rootDir };
}

export function resolveServerConfig(
  config: CmsConfig,
  rootDir: string,
  media: MediaServerConfig | null,
  base: string,
  trailingSlash: AstroConfig["trailingSlash"],
  dev: boolean,
): CmsServerConfig {
  return {
    root: join("/", base, resolveMountPoint(config)),
    trailingSlash,
    storage: resolveServerStorage(config, rootDir),
    media,
    ai: resolveAiServer(config),
    // Nothing stands in front of `astro dev`, while a build checks every request.
    access: dev ? null : resolveAccess(config.access),
    session: resolveSession(config.session),
  };
}

/** Defaults for {@link SessionConfig}. */
const DEFAULT_SESSION: Required<SessionConfig> = {
  maxAgeSeconds: 30 * 24 * 60 * 60,
  accessCheckSeconds: 5 * 60,
};

function resolveSession(session: SessionConfig | undefined): ServerSessionConfig {
  const { maxAgeSeconds, accessCheckSeconds } = { ...DEFAULT_SESSION, ...session };

  return { maxAgeMs: maxAgeSeconds * 1000, accessCheckMs: accessCheckSeconds * 1000 };
}

function resolveAccess(access: AccessConfig | undefined): AccessVerifier | null {
  if (access?.type === "cloudflare") {
    const origin = `https://${access.teamDomain}`;

    return {
      header: "cf-access-jwt-assertion",
      jwksUrl: `${origin}/cdn-cgi/access/certs`,
      issuer: origin,
      audience: access.audience,
    };
  }

  if (!access) return null;

  const { type: _, ...verifier } = access;

  return verifier;
}

/** Defaults for {@link AiLimits}: generous for an editor, bounded for a bill. */
const DEFAULT_AI_LIMITS: Required<AiLimits> = {
  maxRequestBytes: 1024 * 1024,
  maxOutputTokens: 8192,
};

const maxSteps = (config: CmsConfig): number => config.ai?.maxSteps ?? DEFAULT_AI_MAX_STEPS;

/** Where a browser holding the editor's own key sends inference, checked to be one by `validateAi`. */
function byokEndpoint(gateway: AiGateway): GatewayEndpoint | undefined {
  const address = gatewayAddress(gateway);

  return address ? { baseUrl: address.baseUrl, headers: address.headers } : undefined;
}

/** Whether the editor supplies the credential rather than the deployment. */
export function isByok(config: CmsConfig): boolean {
  return config.ai?.credentials === "byok";
}

/**
 * Null when there is no relay to configure, which `byok` is one reason for: the
 * route then has no gateway to reach and refuses, because inference never
 * touches this deployment.
 */
function resolveAiServer(config: CmsConfig): AiServerConfig | null {
  if (!config.ai?.enabled || !config.ai.gateway || isByok(config)) return null;

  return {
    gateway: config.ai.gateway,
    maxSteps: maxSteps(config),
    limits: { ...DEFAULT_AI_LIMITS, ...config.ai.limits },
  };
}
