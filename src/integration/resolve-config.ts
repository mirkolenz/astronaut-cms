/**
 * The one place the parsed config is split in two: what the admin bundle may
 * hold ({@link CmsClientConfig}) and what only the injected route may
 * ({@link CmsServerConfig}), so nothing server-only reaches the browser.
 */
import type { AstroConfig } from "astro";
import type { RemotePattern } from "astro/assets/utils";
import { join } from "pathe";
import {
  DEFAULT_MAX_FILE_SIZE,
  localeSchema,
  type AccessConfig,
  type AiGateway,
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
  ResolvedGateway,
  ResolvedPlatform,
  ServerStorageConfig,
} from "@/integration/types";
import type { ClientLibrary, ClientMediaConfig } from "@/shared/media";
import type { ContentI18n } from "@/shared/i18n";
import { parseRepo } from "@/shared/repo";
import type { CollectionManifest } from "@/shared/types";
import { collectionSlug } from "@/shared/url";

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

/** The site's own `astro.config` `i18n` block. A locale is a bare code or a `{ path, codes }` pair, whose `path` entry ids are built from. */
type AstroI18n = Pick<NonNullable<AstroConfig["i18n"]>, "locales" | "defaultLocale">;

type AstroLocale = AstroI18n["locales"][number];

/** The URL (and therefore content directory) segment of an astro locale entry. */
function localeSegment(locale: AstroLocale): string {
  return typeof locale === "string" ? locale : locale.path;
}

export function resolveContentI18n(
  config: Pick<ParsedCmsConfig, "i18n">,
  astroI18n: AstroI18n | undefined,
): ContentI18n | null {
  if (config.i18n === false) return null;

  const locales = config.i18n?.locales ?? astroI18n?.locales.map(localeSegment);

  if (!locales?.length) return null;

  // Astro's own default is the path of one of its locales, inherited too, so overridden locales have to include it or name another.
  const defaultLocale = config.i18n?.defaultLocale ?? astroI18n?.defaultLocale ?? locales[0];

  if (!defaultLocale) return null;

  if (!locales.includes(defaultLocale)) {
    throw new Error(
      `Content default locale "${defaultLocale}" is not in the configured locales, set 'i18n.defaultLocale' to one of them.`,
    );
  }

  return { locales, defaultLocale };
}

/** The language of the first code of the locale whose path Astro names the default. */
function defaultLanguage({ locales, defaultLocale }: AstroI18n): string | undefined {
  const entry = locales.find((locale) => localeSegment(locale) === defaultLocale);
  const code = typeof entry === "string" ? entry : entry?.codes[0];

  try {
    return code && new Intl.Locale(code).language;
  } catch {
    return undefined;
  }
}

/** The admin's language, by default the site's own where the admin speaks it. */
function resolveLocale(
  locale: SupportedLocale | undefined,
  astroI18n: AstroI18n | undefined,
): SupportedLocale {
  if (locale) return locale;

  return localeSchema.safeParse(astroI18n && defaultLanguage(astroI18n)).data ?? "en";
}

function assertDistinctSlugs(collections: CollectionManifest): void {
  const bySlug = Object.groupBy(Object.keys(collections), collectionSlug);
  const [slug, names] = Object.entries(bySlug).find(([, names = []]) => names.length > 1) ?? [];

  if (names) {
    throw new Error(
      `astronaut-cms: the collections '${names.join("' and '")}' share the admin URL '${slug}', rename all but one of them.`,
    );
  }
}

export function resolveClientConfig(
  config: ParsedCmsConfig,
  astro: { i18n?: AstroI18n; site?: string; base?: string },
  dev: boolean,
  collections: CollectionManifest,
  platform: ResolvedPlatform,
): CmsClientConfig {
  assertDistinctSlugs(collections);

  const ai = enabledAi(config, dev);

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
    ...(ai && { ai: ai.settings }),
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

/** The repository library held to the host's limits, which its uploads and deployed files cannot escape. An object store is subject to neither. */
function withHostLimits(media: ClientMediaConfig, platform: ResolvedPlatform): ClientMediaConfig {
  const hostLimit = Math.min(...Object.values(platform).filter((limit) => limit !== null));

  return {
    ...media,
    repo: { ...media.repo, maxFileSize: Math.min(media.repo.maxFileSize, hostLimit) },
  };
}

/** Enough for the admin to address a file, and nothing an object store could be reached with. */
export function resolveClientMedia({ repo, s3 }: ParsedMedia, dev: boolean): ClientMediaConfig {
  return {
    repo: { ...resolveLibrary(repo), directory: repo.directory },
    s3: s3
      ? {
          ...resolveLibrary(s3),
          publicUrl: s3.publicUrl,
          // Where every presigned upload goes, which the admin's CSP has to allow.
          storeOrigin: new URL(s3.url).origin,
          ...(dev && { directory: s3.devDirectory }),
        }
      : null,
  };
}

/** Server-only, so a bucket or endpoint never reaches the client. */
export function resolveMediaServer({ s3 }: ParsedMedia): MediaServerConfig | null {
  if (!s3) return null;

  // Path-style, so the first segment is the bucket and the rest roots the keys.
  const { origin, pathname } = new URL(s3.url);
  const [bucket = "", ...prefix] = pathname.slice(1).split("/").map(decodeURIComponent);

  return {
    publicUrl: s3.publicUrl,
    prefix: prefix.map((segment) => `${segment}/`).join(""),
    s3: { origin, bucket, region: s3.region },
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
  { base, trailingSlash, site }: Pick<AstroConfig, "base" | "trailingSlash" | "site">,
  dev: boolean,
): CmsServerConfig {
  return {
    ...(!dev && site && { siteOrigin: new URL(site).origin }),
    root: cmsRoot(base, config.mountPoint),
    trailingSlash,
    storage: resolveServerStorage(config, rootDir),
    // Nothing reaches the store in dev, so the route never holds its credential there.
    media: dev ? null : resolveMediaServer(config.media),
    ai: resolveAiServer(config, dev),
    // Nothing stands in front of `astro dev`, while a build checks every request.
    access: dev ? null : resolveAccess(config.access),
    session: {
      maxAgeMs: config.session.maxAgeSeconds * 1000,
      accessCheckMs: config.session.accessCheckSeconds * 1000,
    },
  };
}

/** A setting only a served admin needs, so a build without the admin may leave it unset. */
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

/** The assistant's config apart from its gateway, null when it is disabled or `astro dev` lacks the gateway's account. */
function enabledAi(
  { ai }: ParsedCmsConfig,
  dev: boolean,
): { settings: AiSettings; gateway: AiGateway } | null {
  if (!ai?.enabled) return null;

  const { enabled: _, gateway, ...settings } = ai;

  if (dev && gateway.type === "cloudflare" && !gateway.accountId) return null;

  return { settings, gateway };
}

function resolveAiServer(config: ParsedCmsConfig, dev: boolean): AiServerConfig | null {
  const ai = enabledAi(config, dev);

  return ai && { ...ai.settings, gateway: resolveGateway(ai.gateway) };
}

function resolveGateway(gateway: AiGateway): ResolvedGateway {
  if (gateway.type !== "cloudflare") return gateway;

  return { ...gateway, accountId: adminSetting(gateway.accountId, "ai.gateway.accountId") };
}
