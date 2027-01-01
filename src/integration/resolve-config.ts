/** Split the settings a signed-in editor receives from those only the server uses. */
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
  ServerStorageConfig,
} from "@/integration/types";
import type { ClientLibrary, ClientMediaConfig } from "@/shared/media";
import { DEV_MOUNT } from "@/integration/dev-host";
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

/** The largest file each host takes into the repository library by default, by its adapter: a request body or a deployed file. */
const HOST_FILE_LIMITS = new Map([
  ["@astrojs/vercel", 4_500_000],
  // 6 MB, of which a binary body is base64-encoded and so gets three quarters.
  ["@astrojs/netlify", 4_500_000],
  // The size of a Workers static asset, well below the request limit.
  ["@astrojs/cloudflare", 25 * 1024 * 1024],
]);

/** What the host behind an adapter takes unless it is set up for more, undefined for one without a known limit. */
export const hostFileLimit = (adapter = ""): number | undefined => HOST_FILE_LIMITS.get(adapter);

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
  astro: { i18n?: AstroI18n; site?: string; base?: string; adapter?: { name: string } },
  dev: boolean,
  {
    collections,
    components,
    sidebar,
  }: Pick<CmsClientConfig, "collections" | "components" | "sidebar">,
): CmsClientConfig {
  assertDistinctSlugs(collections);

  const ai = enabledAi(config, dev);
  const home =
    !dev && astro.site ? new URL(astro.base ?? "/", astro.site).href : (astro.base ?? "/");
  const { preview, checks } = config.deployments;
  // Local storage simulates the builds, whose deployments the dev server is.
  const deployed = (url?: string) => (url ? (config.storage.type === "local" ? home : url) : null);

  return {
    media: resolveClientMedia(config.media, dev, hostFileLimit(astro.adapter?.name)),
    contact: config.contact ?? null,
    locale: resolveLocale(config.locale, astro.i18n),
    contentI18n: resolveContentI18n(config, astro.i18n),
    home,
    deployments: { preview: deployed(preview), site: deployed(checks && astro.site) },
    ...(ai && { ai: ai.settings }),
    collections,
    components,
    sidebar,
  };
}

/** What every library resolves alike, taking files of up to `maxFileSize` unless it sets its own limit. */
function resolveLibrary(
  library: ParsedMedia["repo"] | ParsedS3,
  maxFileSize = DEFAULT_MAX_FILE_SIZE,
): ClientLibrary {
  return {
    label: library.label ?? null,
    extensions: library.allowedExtensions ?? null,
    minFileSize: library.minFileSize ?? null,
    maxFileSize: library.maxFileSize ?? maxFileSize,
    imageOptimization: library.optimizeImages || null,
  };
}

/** Enough for the admin to address a file, and nothing an object store could be reached with. `hostLimit` is the {@link hostFileLimit}. */
export function resolveClientMedia(
  { repo, s3 }: ParsedMedia,
  dev: boolean,
  hostLimit?: number,
): ClientMediaConfig {
  return {
    repo: { ...resolveLibrary(repo, hostLimit), directory: repo.directory },
    s3: s3
      ? {
          ...resolveLibrary(s3),
          publicUrl: s3.publicUrl,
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
  if (storage.type === "local") {
    return { type: "local", rootDir };
  }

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

/**
 * The one origin a build serves the admin on, so sign-in and cookies never depend on the host a request names.
 * Never the site's, whose pages could otherwise act as an editor. Cookies ignore the port, so it makes no difference.
 */
function resolveAdminOrigin(adminOrigin: string | undefined, site: string | undefined): string {
  const origin = adminSetting(adminOrigin, "adminOrigin");

  // The admin links to the site, which is never at its own address.
  if (new URL(adminSetting(site, "site")).hostname === new URL(origin).hostname) {
    throw new Error(
      "astronaut-cms: the admin needs an address of its own. Set 'adminOrigin' and Astro's 'site' to different domains, such as https://cms.example.com and https://example.com.",
    );
  }

  return origin;
}

export function resolveServerConfig(
  config: ParsedCmsConfig,
  rootDir: string,
  { base, site }: Pick<AstroConfig, "base" | "site">,
  dev: boolean,
): CmsServerConfig {
  return {
    adminOrigin: dev ? undefined : resolveAdminOrigin(config.adminOrigin, site),
    privacyUrl: config.privacyUrl,
    legalNoticeUrl: config.legalNoticeUrl,
    devMount: dev ? join("/", base, DEV_MOUNT) : undefined,
    originTrialToken: config.webmcp?.enabled ? config.webmcp.originTrialToken : undefined,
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

  throw new Error(`astronaut-cms: the admin needs '${path}'. Set it or build without 'admin'.`);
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
