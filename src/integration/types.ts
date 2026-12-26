import type { ComponentManifest, SidebarItem } from "@/internal/user-config";
import type { ContentI18n } from "@/shared/i18n";
import type { ClientMediaConfig, S3Target } from "@/shared/media";
import type { CollectionManifest } from "@/shared/types";
import type {
  AccessConfig,
  AiGateway,
  BuildMode,
  ParsedCmsConfig,
  PlatformConfig,
  StorageType,
  SupportedLocale,
} from "@/integration/config-schema";

/** How a request's proxy identity is checked, null where none is configured or in `astro dev`. */
export type AccessVerifier = Required<Omit<Extract<AccessConfig, { type: "jwt" }>, "type">>;

export type ResolvedPlatform = Required<PlatformConfig>;

/** A gateway with everything a request to it needs, except its credential. */
export type ResolvedGateway =
  | Exclude<AiGateway, { type: "cloudflare" }>
  | (Extract<AiGateway, { type: "cloudflare" }> & { accountId: string });

/** The enabled assistant's config as the admin reads it. */
export type AiSettings = Omit<NonNullable<ParsedCmsConfig["ai"]>, "enabled" | "gateway">;

/** {@link AiSettings} with the gateway, which the relay route alone imports, like {@link MediaServerConfig}. */
export type AiServerConfig = AiSettings & { gateway: ResolvedGateway };

/** Image optimization with every default filled in. */
export type ResolvedImageOptimization = Exclude<
  ParsedCmsConfig["media"]["repo"]["optimizeImages"],
  false
>;

/**
 * What the injected media route needs to reach the store. Server-only: it is
 * imported by the route alone, so a bucket name or endpoint never reaches the
 * admin bundle.
 */
export interface MediaServerConfig {
  /** Where the library's keys are served, which is where a read is sent. */
  publicUrl: string;
  /** Normalized to "" or "prefix/". */
  prefix: string;
  /** The store's S3 API. */
  s3: S3Target;
}

/**
 * Storage as the server resolves it: fully defaulted, and carrying what no
 * browser may see. The `local` variant exists only for `astro dev`.
 */
export type ServerStorageConfig =
  | { type: "local"; rootDir: string }
  // Its `repo` split into `owner` and the bare name.
  | (Branches<"github"> & { owner: string })
  | Branches<"gitlab">;

/** A parsed Git backend with how its branches build. */
type Branches<T extends StorageType> = Extract<ParsedCmsConfig["storage"], { type: T }> & {
  clientId: string;
  builds: BuildMode;
  deploymentChecks: readonly string[];
};

/**
 * Everything the injected route needs and the admin bundle must never hold: the
 * repository credential's identity, the object store's endpoint and bucket, the
 * AI gateway. Imported solely by `server/`, so it is bundled into the SSR output
 * alone.
 */
export interface CmsServerConfig {
  /** Public admin origin, or the adapter's request origin when omitted. */
  adminOrigin?: string;
  privacyUrl?: string;
  legalNoticeUrl?: string;
  /** Path everything the CMS serves lives under, the site `base` joined with the `mountPoint`. */
  root: string;
  /** The site's `trailingSlash` policy, which the CMS's own URLs have to follow for Astro to match them. */
  trailingSlash: "always" | "never" | "ignore";
  /** Public token for the admin page's Origin-Trial header. */
  originTrialToken?: string;
  storage: ServerStorageConfig;
  /** The object store, null when there is none or a dev run keeps it in the working tree. */
  media: MediaServerConfig | null;
  /** Null when the assistant is disabled. */
  ai: AiServerConfig | null;
  access: AccessVerifier | null;
  session: ServerSessionConfig;
}

/** The session config with its defaults applied, in milliseconds. */
export interface ServerSessionConfig {
  maxAgeMs: number;
  accessCheckMs: number;
}

export interface CmsClientConfig {
  /** The media libraries, minus everything only the server may know. */
  media: ClientMediaConfig;
  /** Who editors turn to for what the CMS cannot do, null when nobody is named. */
  contact: string | null;
  /** Default admin panel UI language. Distinct from `contentI18n`, which is about the site's content. */
  locale: SupportedLocale;
  /** The site's content languages, or null when it is single-language. */
  contentI18n: ContentI18n | null;
  /** The site's home page, the deployed one where `site` names it, the local one in dev. */
  home: string;
  /**
   * Where the draft branch's preview (a URL pattern) and the published site are
   * deployed, each null when it is not set or nothing is deployed.
   */
  deployments: { preview: string | null; site: string | null };
  ai?: AiSettings;
  /** Present exactly when the tools are exposed to agents in the browser. */
  webmcp?: true;
  collections: CollectionManifest;
  components: ComponentManifest;
  sidebar: SidebarItem[];
}
