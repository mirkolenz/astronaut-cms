/**
 * The one place the parsed config is split in two: what the admin bundle may
 * hold ({@link CmsClientConfig}) and what only the injected route may
 * ({@link CmsServerConfig}). The schema applies the static defaults, this the
 * ones that depend on the site, so nothing server-only can reach the browser by
 * accident.
 */
import type { AstroConfig } from "astro";
import type { RemotePattern } from "astro/assets/utils";
import { join } from "pathe";
import {
  DEFAULT_MAX_FILE_SIZE,
  localeSchema,
  type AccessConfig,
  type ParsedCmsConfig,
  type SupportedLocale,
} from "@/integration/config-schema";
import type {
  AccessVerifier,
  AiServerConfig,
  AiSettings,
  CmsClientConfig,
  CmsServerConfig,
  MediaServerConfig,
  ResolvedPlatform,
  ServerStorageConfig,
} from "@/integration/types";
import {
  s3BaseUrl,
  type ClientLibrary,
  type ClientMediaConfig,
  type S3Target,
} from "@/shared/media";
import type { ContentI18n } from "@/shared/i18n";
import { parseRepo } from "@/shared/repo";
import type { CollectionManifest } from "@/shared/types";

/** Limit Astro's image optimizer to the library origin and path. An omitted port matches any. */
export function mediaRemotePattern(publicUrl: string): RemotePattern {
  const url = new URL(publicUrl);

  return {
    protocol: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: url.port || (url.protocol === "https:" ? "443" : "80"),
    pathname: join(url.pathname, "**"),
  };
}

type ParsedMedia = ParsedCmsConfig["media"];

type ParsedS3 = NonNullable<ParsedMedia["s3"]>;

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
export function resolvePlatform(
  config: Pick<ParsedCmsConfig, "platform">,
  adapter?: string,
): ResolvedPlatform {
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
 * code or a `{ path, codes }` pair, whose `path` is the URL (and therefore the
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
  config: Pick<ParsedCmsConfig, "i18n">,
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

/** The admin's language, by default the site's own where the admin speaks it. */
function resolveLocale(
  locale: SupportedLocale | undefined,
  astroI18n: AstroI18n | undefined,
): SupportedLocale {
  if (locale) return locale;

  const language = astroI18n && new Intl.Locale(astroI18n.defaultLocale).language;

  return localeSchema.safeParse(language).data ?? "en";
}

export function resolveClientConfig(
  config: ParsedCmsConfig,
  astro: { i18n?: AstroI18n; site?: string; base?: string },
  dev: boolean,
  collections: CollectionManifest,
  platform: ResolvedPlatform,
): CmsClientConfig {
  const ai = resolveAiServer(config);

  return {
    storageType: config.storage.type,
    media: withHostLimits(resolveClientMedia(config.media, dev), platform),
    contact: config.contact ?? null,
    locale: resolveLocale(config.locale, astro.i18n),
    contentI18n: resolveContentI18n(config, astro.i18n),
    home: !dev && astro.site ? new URL(astro.base ?? "/", astro.site).href : (astro.base ?? "/"),
    // The working tree is already the live content: there is no draft branch to
    // merge in either direction or deploy, only changes to keep or throw away.
    deployments:
      config.storage.type !== "local"
        ? {
            preview: config.deployments.preview ?? null,
            site: config.deployments.checks ? (astro.site ?? null) : null,
          }
        : { preview: null, site: null },
    ...(ai && { ai: withoutGateway(ai) }),
    ...(config.webmcp?.enabled && {
      webmcp: { originTrialToken: config.webmcp.originTrialToken },
    }),
    collections,
  };
}

/** What every library resolves alike. */
function resolveLibrary(library: ParsedMedia["repo"] | ParsedS3): ClientLibrary {
  return {
    label: library.label ?? null,
    extensions: library.allowedExtensions ?? null,
    minFileSize: library.minFileSize ?? null,
    maxFileSize: library.maxFileSize,
    imageOptimization: library.optimizeImages || null,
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

/**
 * Enough for the admin to address a file, and nothing an object store could be
 * reached with. A dev run keeps the store's bytes in its dev directory, but the
 * reference format is the store's either way, so it cannot differ between a
 * dev run and the build.
 */
export function resolveClientMedia({ repo, s3 }: ParsedMedia, dev: boolean): ClientMediaConfig {
  return {
    repo: { ...resolveLibrary(repo), directory: repo.directory },
    s3: s3
      ? {
          ...resolveLibrary(s3),
          publicUrl: s3.publicUrl,
          // Where every presigned upload goes, which the admin's CSP has to allow.
          storeOrigin: s3BaseUrl(storeS3(s3)).origin,
          ...(dev && { directory: s3.devDirectory }),
        }
      : null,
  };
}

/**
 * Server-only, imported by the injected route alone, so a bucket or endpoint
 * never reaches the client.
 */
export function resolveMediaServer({ s3 }: ParsedMedia): MediaServerConfig | null {
  if (!s3) return null;

  return {
    publicUrl: s3.publicUrl,
    prefix: s3.prefix && `${s3.prefix}/`,
    cacheControl: s3.cacheControl,
    s3: storeS3(s3),
  };
}

/** The R2 preset is the S3 API with Cloudflare's endpoint filled in. */
function storeS3(s3: ParsedS3): S3Target {
  if (s3.provider === "r2") {
    return {
      endpoint: `https://${s3.accountId}.r2.cloudflarestorage.com`,
      pathStyle: true,
      bucket: s3.bucket,
    };
  }

  return {
    endpoint: s3.endpoint,
    region: s3.region,
    pathStyle: s3.forcePathStyle,
    bucket: s3.bucket,
  };
}

export function resolveServerStorage(
  { storage, deployments }: ParsedCmsConfig,
  rootDir: string,
): ServerStorageConfig {
  if (storage.type === "local") return { type: "local", rootDir };

  const clientId = adminSetting(storage.clientId, "storage.clientId");
  // How the branches build and where their deployments report.
  const branches = {
    clientId,
    builds: deployments.builds,
    deploymentChecks: deployments.checks ?? [],
  };

  if (storage.type === "github") return { ...storage, ...parseRepo(storage.repo), ...branches };

  return { ...storage, ...branches };
}

/** Where everything the CMS serves lives, the site `base` joined with the `mountPoint`. */
export const cmsRoot = (base: string, mountPoint: string): string => join("/", base, mountPoint);

export function resolveServerConfig(
  config: ParsedCmsConfig,
  rootDir: string,
  media: MediaServerConfig | null,
  base: string,
  trailingSlash: AstroConfig["trailingSlash"],
  dev: boolean,
  site?: string,
): CmsServerConfig {
  return {
    ...(!dev && site && { siteOrigin: new URL(site).origin }),
    root: cmsRoot(base, config.mountPoint),
    trailingSlash,
    storage: resolveServerStorage(config, rootDir),
    media,
    ai: resolveAiServer(config),
    // Nothing stands in front of `astro dev`, while a build checks every request.
    access: dev ? null : resolveAccess(config.access),
    session: {
      maxAgeMs: config.session.maxAgeSeconds * 1000,
      accessCheckMs: config.session.accessCheckSeconds * 1000,
    },
  };
}

/**
 * A setting only a served admin needs, so a build without one may leave it
 * unset, such as when the environment that supplies it is not there.
 */
function adminSetting(value: string | undefined, path: string): string {
  if (value) return value;

  throw new Error(
    `astronaut-cms: the admin needs '${path}'. Set it, or build without the admin with 'admin: false'.`,
  );
}

function resolveAccess(access: AccessConfig | undefined): AccessVerifier | null {
  if (!access) return null;

  const audience = adminSetting(access.audience, "access.audience");

  if (access.type === "cloudflare") {
    const origin = `https://${adminSetting(access.teamDomain, "access.teamDomain")}`;

    return {
      header: "cf-access-jwt-assertion",
      jwksUrl: `${origin}/cdn-cgi/access/certs`,
      issuer: origin,
      audience,
    };
  }

  const { type: _, ...verifier } = access;

  return { ...verifier, audience };
}

/** The assistant's config, null when it is disabled. */
function resolveAiServer({ ai }: ParsedCmsConfig): AiServerConfig | null {
  if (!ai?.enabled) return null;

  const { enabled: _, ...server } = ai;

  return server;
}

function withoutGateway(ai: AiServerConfig): AiSettings {
  const { gateway: _, ...settings } = ai;

  return settings;
}
