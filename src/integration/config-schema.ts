/**
 * The integration's options, as a schema and the types derived from it. Only
 * integration-time code imports the schema, everything else the types alone.
 */
import { z } from "astro/zod";
import { DEFAULT_AI_MAX_STEPS, REASONING_EFFORTS } from "@/shared/ai";
import { DEFAULT_MOUNT_POINT } from "@/shared/auth";
import { GITLAB_CLOUD } from "@/shared/repo";
import { trimSlashes } from "@/shared/url";

/** A string that has to be set, `error` saying what it holds. */
const required = (error: string) => z.string({ error }).min(1, { error });

const httpUrl = (error?: string) => z.url({ protocol: /^https?$/, error });

const positiveInt = z.int().positive();

/** Between 0 and 1. */
const fraction = z.number().min(0).max(1);

const sessionSchema = z.strictObject({
  /** How long a session lasts after sign-in, however often it is renewed, in seconds (default: 30 days). */
  maxAgeSeconds: positiveInt.default(30 * 24 * 60 * 60),
  /**
   * How long the provider's confirmation that the editor may still write to the
   * repository stands, in seconds (default: 5 minutes). This is how quickly a
   * revoked editor loses access, `0` confirms on every request.
   */
  accessCheckSeconds: z
    .int()
    .nonnegative()
    .default(5 * 60),
});

/**
 * An editor's session. The cookie is stateless and cannot be torn up before it
 * expires, so what revokes an editor is the provider: once their access or the
 * app's grant is gone, the next confirmation signs them out.
 */
export type SessionConfig = z.input<typeof sessionSchema>;

const lfsSchema = z.strictObject({
  /** Only these paths are fetched (default: every path `.gitattributes` routes through LFS). */
  include: z.array(z.string()).optional(),
  /** These paths are never fetched, their pointers stay in place. */
  exclude: z.array(z.string()).optional(),
  /** Keep a pointer whose object fails to download, with a warning, instead of failing the build (default: false). */
  skipDownloadErrors: z.boolean().default(false),
});

/**
 * Which Git LFS objects a build fetches where the host cloned without them.
 * Paths are gitignore patterns relative to the project root, so `masters`
 * matches that directory at any depth and `/masters` only at the root.
 */
export type LfsConfig = z.input<typeof lfsSchema>;

// Optional, since only a build that ships the admin needs it, see `resolveAccess`.
const audience = required(
  "Expected the audience, without it any token the proxy signs would do",
).optional();

const accessSchema = z.discriminatedUnion("type", [
  z.strictObject({
    /** Cloudflare Access. */
    type: z.literal("cloudflare"),
    /** The team domain, such as `acme.cloudflareaccess.com`. */
    teamDomain: z.hostname('Expected a bare host such as "acme.cloudflareaccess.com"').optional(),
    /** The Application Audience (AUD) tag of the Access application. */
    audience,
  }),
  z.strictObject({
    /**
     * Any proxy that signs a JWT into a header with keys it publishes as a
     * JWKS, such as Google Cloud IAP or Pomerium.
     */
    type: z.literal("jwt"),
    /** The request header carrying the token. */
    header: z.string().min(1),
    /** Where the proxy publishes its signing keys, an https URL. */
    jwksUrl: z.url({ protocol: /^https$/, error: "Expected an https URL" }),
    /** The token's `iss`. */
    issuer: z.string().min(1),
    /** The token's `aud`. */
    audience,
  }),
]);

/**
 * An access proxy in front of the site that signs who is asking into a header,
 * as a JWT. A build then refuses every CMS request without a valid one, so a
 * hostname the proxy does not cover, a `*.workers.dev` address or the origin
 * itself, reaches nothing. A session is bound to the identity it was started
 * under, so a copied cookie is no use without the same login at the proxy.
 * `astro dev` has no proxy in front of it and checks nothing. `teamDomain` and
 * `audience` may stay unset wherever no build ships the admin.
 */
export type AccessConfig = z.input<typeof accessSchema>;

const buildModeSchema = z.enum(["on-demand", "every-save"]);

/**
 * When the host builds the draft branch. `"on-demand"` starts every draft commit
 * with `[skip ci]`, which hosts and CI skip, and builds once an editor asks for
 * a preview or publishes. `"every-save"` builds each commit.
 */
export type BuildMode = z.input<typeof buildModeSchema>;

const deploymentsSchema = z
  .strictObject({
    /**
     * URL pattern of a draft branch's deployment. Supports two placeholders:
     * `{branch}` (raw branch, e.g. `cms/alice`) and `{slug}` (lowercased with
     * non-alphanumerics replaced by `-`, e.g. `cms-alice`).
     *
     * Examples:
     * - Netlify: `https://{slug}--my-site.netlify.app`
     * - Cloudflare: `https://{slug}-my-worker.my-account.workers.dev`
     * - Vercel: `https://my-site-git-{slug}-team.vercel.app`
     */
    preview: httpUrl("Expected an HTTP or HTTPS preview URL").optional(),
    /**
     * Exact names of the commit statuses or check runs that report a deployment,
     * of the preview and the site alike, such as the names of the CI jobs that
     * deploy them. Any of them counts, the others on a commit are ignored.
     */
    checks: z.array(z.string().trim().min(1)).min(1).optional(),
    /** When the host builds the draft branch (default: `"on-demand"`). See {@link BuildMode}. */
    builds: buildModeSchema.default("on-demand"),
  })
  .refine(({ preview, checks }) => !preview || !!checks, {
    path: ["checks"],
    message: "Set deployments.checks to the names of the checks that deploy this preview.",
  });

/**
 * How your host deploys the site and each draft branch of a Git backend. The
 * admin links the draft branch's preview, shows whether it is still building,
 * and links the page of each changed entry whose collection names a `preview`
 * path in `cms.config`. After publishing, it follows the deployment of Astro's
 * `site` the same way.
 */
export type DeploymentsConfig = z.input<typeof deploymentsSchema>;

const platformSchema = z.strictObject({
  /** Largest request body the host passes to the server, in bytes. */
  maxRequestSize: positiveInt.nullable().optional(),
  /** Largest single file the host deploys, in bytes. */
  maxAssetSize: positiveInt.nullable().optional(),
});

/**
 * Limits of the host the site deploys to, which bound what the repository
 * library takes. Detected from the adapter: Vercel and Netlify pass request
 * bodies of up to 4.5 MB to a function, Cloudflare up to 100 MB on its Free and
 * Pro plans and deploys no file over 25 MiB. Set one for a host the adapter
 * does not tell apart (e.g. a Cloudflare Business plan), `null` lifts it.
 */
export type PlatformConfig = z.input<typeof platformSchema>;

const webmcpSchema = z.strictObject({
  /** Expose the tools to agents in the browser (default: false). */
  enabled: z.boolean().optional(),
  /**
   * Chrome origin trial token for this deployment's origin, served as the
   * `Origin-Trial` header on the admin page.
   *
   * WebMCP is an origin trial through Chrome 156, so without a token the API is
   * simply absent and nothing is exposed. Register the origin at
   * https://developer.chrome.com/origintrials, for local development enable
   * `chrome://flags/#enable-webmcp-testing` instead. Drop this once the API
   * ships unflagged.
   */
  originTrialToken: z.string().optional(),
});

/**
 * WebMCP: the admin hands an agent running in the editor's own browser the same
 * tools the built-in assistant uses, through `document.modelContext`, instead of
 * a page to scrape. The agent is the editor's, either the browser's own or one
 * they installed, so it spends no credential of this deployment's and reaches
 * the CMS through the editor's session and nothing else.
 *
 * Everything that bounds the built-in assistant bounds it too: each tool is one
 * operation on the CMS server, nothing publishes, a write joins the pending
 * changeset for a human to review, and the server refuses to remove or move a
 * file content still references. What is genuinely new is that the agent is not
 * one this project wrote, which is why it is off unless you turn it on.
 */
export type WebmcpConfig = z.input<typeof webmcpSchema>;

const gatewaySchema = z.discriminatedUnion(
  "type",
  [
    z.strictObject({ type: z.literal("netlify") }),
    z.strictObject({ type: z.literal("vercel") }),
    z.strictObject({
      type: z.literal("cloudflare"),
      accountId: z.string().min(1),
      gatewayId: z.string().optional(),
    }),
    z.strictObject({ type: z.literal("custom"), baseUrl: httpUrl() }),
  ],
  { error: 'Expected a gateway such as { type: "netlify" }' },
);

/**
 * Which gateway to reach, and where its credential comes from.
 *
 * - `netlify` / `vercel`: the platform injects both the base URL and the key, so
 *   a bare `{ type }` is enough on those hosts.
 * - `cloudflare`: provide `accountId` (and optionally `gatewayId`). A Cloudflare
 *   API token with AI Gateway permission comes from the `CLOUDFLARE_API_TOKEN`
 *   environment variable.
 * - `custom`: any OpenAI-compatible gateway via `baseUrl`. The key, optional
 *   since a local model server needs none, comes from the
 *   `ASTRONAUT_CMS_AI_API_KEY` environment variable.
 */
export type AiGateway = z.input<typeof gatewaySchema>;

const modelSchema = z.strictObject({
  /** Gateway-qualified model id, e.g. `"anthropic/claude-opus-4.7"`. */
  id: required('Expected a model id such as "anthropic/claude-opus-4.7"'),
  /**
   * The reasoning efforts it accepts, offered to the editor in this order.
   * Absent, the editor is offered none and the gateway's default applies.
   */
  reasoning: z.array(z.enum(REASONING_EFFORTS)).optional(),
});

/** A model the assistant may use. */
export type AiModel = z.input<typeof modelSchema>;

const aiLimitsSchema = z.strictObject({
  /**
   * Largest request body the relay forwards, in bytes, a positive integer
   * (default: 4 MiB). The assistant also bounds its history and attachments by it.
   */
  maxRequestBytes: positiveInt.default(4 * 1024 * 1024),
  /** Ceiling clamped onto the request's `max_tokens`, a positive integer (default: 8192). */
  maxOutputTokens: positiveInt.default(8192),
});

/**
 * How large one request through the relay may be. The relay holds the gateway
 * credential, so without these an editor's session is a licence to bill the
 * site's account through one enormous request or one unbounded completion.
 *
 * How *often* an editor may call is not here: a turn is up to `maxSteps` relay
 * requests, so the rate ceiling is derived from that rather than configured
 * beside it (see `ai/handler.ts`). Both bind one warm instance rather than the
 * deployment (see `RateLimiter`), so treat them as a brake rather than a budget
 * and set a spending cap at the gateway as well.
 */
export type AiLimits = z.input<typeof aiLimitsSchema>;

const aiSchema = z.strictObject({
  /** Enable the assistant and inject the relay route (default: false). */
  enabled: z.boolean().optional(),
  /** AI gateway. Its credential comes from the environment, see {@link AiGateway}. */
  gateway: gatewaySchema,
  /**
   * Models the assistant may use, each with the reasoning efforts it accepts.
   * The first is the default, and the relay rejects any model not listed.
   */
  models: z.array(modelSchema).min(1, "Expected at least one model"),
  /** Maximum model/tool round-trips per turn, a positive integer (default: 24). */
  maxSteps: positiveInt.default(DEFAULT_AI_MAX_STEPS),
  /** Abuse controls applied by the relay. See {@link AiLimits}. */
  limits: aiLimitsSchema.prefault({}),
  /** Site-specific guidance appended to the assistant's system prompt, such as a style guide. */
  instructions: z.string().optional(),
});

/**
 * Agentic AI assistant. The browser runs the agent loop, but every tool it calls
 * is one operation on the CMS server, so the model reaches exactly what the UI
 * reaches and no further. Only raw model inference is proxied, through a
 * stateless relay that adds the gateway credential. One request per model call,
 * so no serverless duration limit can cut a turn in half.
 */
export type AiConfig = z.input<typeof aiSchema>;

export const localeSchema = z.enum(["en", "de"]);

export type SupportedLocale = z.input<typeof localeSchema>;

const productionBranch = z
  .string()
  .min(1)
  .refine(
    (branch) => branch !== "cms" && !branch.startsWith("cms/"),
    "Choose a production branch outside the CMS draft namespace.",
  )
  .default("main");

const storageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("local") }),
  z.strictObject({
    /**
     * A GitHub App, which is the only GitHub authentication the CMS accepts.
     * Register one, install it on the repository with Contents and Pull
     * requests write permission, and set its client id here and its client
     * secret in `ASTRONAUT_CMS_GITHUB_CLIENT_SECRET`.
     *
     * A classic OAuth App is deliberately unsupported: the token it issues is
     * coarse, covers every repository the editor can reach, and never expires,
     * which is a poor thing for a deployment to hold on an editor's behalf.
     * A GitHub App issues a token limited to the installation that expires in
     * hours and refreshes itself.
     */
    type: z.literal("github"),
    repo: required('Expected the repository as "owner/repo"'),
    branch: productionBranch,
    /** Required wherever the admin is served, a build with `admin: false` may omit it. */
    clientId: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("gitlab"),
    project: required('Expected the project as "group/project"'),
    branch: productionBranch,
    /** Required wherever the admin is served, a build with `admin: false` may omit it. */
    clientId: z.string().optional(),
    instanceUrl: z.url({ protocol: /^https$/ }).default(GITLAB_CLOUD),
    /**
     * OAuth scopes (default: `["api"]`). Note that GitLab's API-based writes
     * (commits, merge requests) require `api`, the narrower `write_repository`
     * scope only covers Git-over-HTTP and is insufficient here.
     */
    scopes: z.array(z.string()).default(["api"]),
  }),
]);

export type StorageConfig = z.input<typeof storageSchema>;

/** Where content is stored: a provider's repository, or the working tree in `astro dev`. */
export type StorageType = StorageConfig["type"];

const imageFormatSchema = z.enum(["jpeg", "png", "webp", "avif"]);

/** The formats a browser canvas can encode to, and therefore convert into. */
export type ImageOutputFormat = z.input<typeof imageFormatSchema>;

const imageOptimizationSchema = z.strictObject({
  /** Widest an upload may be, in pixels. Wider ones are scaled down, aspect ratio intact (default: 2048). */
  maxWidth: positiveInt.default(2048),
  /** Tallest an upload may be, in pixels (default: 2048). */
  maxHeight: positiveInt.default(2048),
  /**
   * Size in bytes above which an image is re-encoded even when its dimensions
   * already fit (default: 8 MiB). Quality steps down from `quality` towards
   * `minQuality` until the result fits, so this is a threshold rather than a
   * guarantee: an image that will not compress that far is uploaded at
   * `minQuality`. Lossless PNG output ignores it entirely.
   */
  maxFileSize: positiveInt.default(8 * 1024 * 1024),
  /**
   * Convert every upload into this format, e.g. `"webp"` to keep the library in
   * one modern format. Omitted, each image keeps the format it arrived in.
   * `"avif"` falls back to the original in browsers that cannot encode it.
   */
  format: imageFormatSchema.optional(),
  /** Encoder quality for lossy formats, between 0 and 1 (default: 0.92). */
  quality: fraction.default(0.92),
  /** Lowest quality the `maxFileSize` ladder descends to (default: 0.5). */
  minQuality: fraction.default(0.5),
});

/**
 * Client-side image processing, applied to every upload the browser can decode
 * (JPEG, PNG, WebP, AVIF). SVG, GIF and non-images are never touched, and an
 * image already inside every limit is passed through as its original bytes
 * rather than re-encoded.
 *
 * It is a guard against the 12 MP phone original, not a substitute for astro's
 * asset pipeline: the library keeps one sensible master, and the build still
 * derives the per-breakpoint variants a page actually serves.
 */
export type ImageOptimizationConfig = z.input<typeof imageOptimizationSchema>;

/**
 * Largest file a library takes unless it sets its own limit, the largest static
 * asset Cloudflare deploys. Every library shares it, so a dev run, whose object
 * store uploads pass through the CMS route too, refuses exactly what the build
 * does.
 */
export const DEFAULT_MAX_FILE_SIZE = 25 * 1024 * 1024;

/** What every library takes. */
const libraryShape = {
  /** The library's name in the admin, overriding the translated default. */
  label: z.string().optional(),
  /**
   * Restricts the library to these extensions, each with its leading dot (e.g. `[".svg", ".png"]`).
   * Repository uploads default to common media and document types. They are matched as the end of a file name,
   * so one without its dot would admit any name ending in the same letters.
   */
  allowedExtensions: z
    .array(
      z
        .string()
        .regex(/^\.[^/]+$/, 'Expected an extension with its leading dot, such as ".png"')
        .toLowerCase(),
    )
    .optional(),
  /**
   * How the browser reshapes an image before it is uploaded here. Enabled with
   * the defaults of {@link ImageOptimizationConfig}, pass `false` to upload
   * every original untouched.
   */
  optimizeImages: z.union([imageOptimizationSchema, z.literal(false)]).prefault({}),
  /**
   * Smallest file the library accepts, in bytes. Checked against the upload as
   * it is sent, so after image optimization where that is enabled.
   */
  minFileSize: z.int().nonnegative().optional(),
  /** Largest file the library accepts, in bytes, checked like `minFileSize` (default: 25 MiB). */
  maxFileSize: positiveInt.default(DEFAULT_MAX_FILE_SIZE),
};

const repoMediaSchema = z.strictObject({
  ...libraryShape,
  /** Repository directory holding the library (default: "src/assets"). */
  directory: z.string().overwrite(trimSlashes).default("src/assets"),
  /** Fail a build that publishes an unchanged image from this library. */
  failOnOriginalImages: z.boolean().default(false),
});

/**
 * The repository library. Uploads join the pending changeset and publish with
 * it, and astro's asset pipeline optimizes and bundles what content references.
 *
 * Its uploads stream through the CMS route, so `maxFileSize` never exceeds the
 * host's request limit, nor the size of a file it deploys (see {@link PlatformConfig}).
 * A media file on a path `.gitattributes` routes through Git LFS is stored there, as `git lfs` would.
 */
export type RepoMediaConfig = z.input<typeof repoMediaSchema>;

const objectStoreShape = {
  ...libraryShape,
  /** Bucket holding the library. */
  bucket: z.string().min(1),
  /** Key prefix the library is rooted at, e.g. "media" (default: the bucket root). */
  prefix: z.string().overwrite(trimSlashes).default(""),
  /**
   * Public base URL the library's keys are served under, e.g.
   * `https://cdn.example.com`. It must serve the same `prefix` root, since a
   * key is appended to it verbatim.
   *
   * A CDN that holds the bucket credential itself (CloudFront with an origin
   * access control, an R2 custom domain) is a public base as far as this is
   * concerned: set it to the CDN and the bucket stays closed.
   */
  publicUrl: httpUrl(
    'Expected the base URL the library\'s keys are served under, such as "https://cdn.example.com"',
  ).overwrite(trimSlashes),
  /**
   * Where `astro dev` keeps the library instead of the bucket, relative to the
   * project root (default: ".astronaut-cms/s3"). Dev reads and writes only this
   * directory, the build only the bucket, and `astronaut-cms media pull` and
   * `push` move files between the two.
   *
   * Only the bytes move: a reference is still written as the store's URL, so an
   * entry edited in dev builds unchanged.
   */
  devDirectory: z.string().overwrite(trimSlashes).default(".astronaut-cms/s3"),
  /**
   * The `Cache-Control` every upload is stored with (default: "public, max-age=3600").
   */
  cacheControl: z.string().default("public, max-age=3600"),
};

const s3EndpointSchema = z.strictObject({
  ...objectStoreShape,
  provider: z.literal("s3").optional(),
  /** API endpoint, e.g. `https://s3.eu-central-1.amazonaws.com`. */
  endpoint: httpUrl(
    'Expected the S3 API endpoint, such as "https://s3.eu-central-1.amazonaws.com"',
  ).overwrite(trimSlashes),
  /** Signing region (default: inferred from `endpoint` on AWS, R2 and B2, falling back to "us-east-1"). */
  region: z.string().optional(),
  /** Address objects as `<endpoint>/<bucket>/<key>` rather than by virtual host (default: false). */
  forcePathStyle: z.boolean().default(false),
});

/** Any S3-compatible object store (AWS S3, MinIO, Backblaze B2, Hetzner, ...). */
export type S3EndpointMediaConfig = z.input<typeof s3EndpointSchema>;

const r2Schema = z.strictObject({
  ...objectStoreShape,
  provider: z.literal("r2"),
  /** Cloudflare account id, for the S3 API endpoint. */
  accountId: z.string().min(1),
});

/**
 * Cloudflare R2 through its S3 API.
 *
 * Public serving needs a custom domain on the bucket: the `*.r2.dev` hostname is
 * rate-limited and not meant for production traffic.
 */
export type R2MediaConfig = z.input<typeof r2Schema>;

const s3MediaSchema = z.discriminatedUnion("provider", [s3EndpointSchema, r2Schema]);

/**
 * An object store, addressed through its S3 API. Uploads go straight from the
 * browser to the bucket and take effect immediately rather than joining the
 * changeset. Content stores each file's public URL, which astro optimizes as a
 * remote image at build time (the integration authorizes `publicUrl` for it),
 * so visitors are served the optimized variants rather than the originals.
 *
 * It needs the injected media route, and therefore an SSR adapter, because no
 * bucket credential may ever reach the browser. Credentials come exclusively
 * from that route's environment: `ASTRONAUT_CMS_S3_ACCESS_KEY_ID`,
 * `ASTRONAUT_CMS_S3_SECRET_ACCESS_KEY` and optionally
 * `ASTRONAUT_CMS_S3_SESSION_TOKEN`.
 */
export type S3MediaConfig = z.input<typeof s3MediaSchema>;

const mediaSchema = z.strictObject({
  /** The library in the repository, which content and media publish together from. */
  repo: repoMediaSchema.prefault({}),
  /** An object store beside it. See {@link S3MediaConfig}. */
  s3: s3MediaSchema.optional(),
});

/**
 * The media libraries. The repository library is always there, and an object
 * store can be configured beside it, each with its own entry in the admin's
 * sidebar. Each one decides for itself what it takes: extensions and size bounds
 * say what an editor may upload where, e.g. SVG logos into the repository and
 * photos into the store. Bounds may overlap, since the editor picks the library
 * and the bounds only refuse what does not belong there.
 */
export type MediaConfig = z.input<typeof mediaSchema>;

export const cmsConfigSchema = z.strictObject({
  /** Path to the CMS config file, absolute or relative to the project root (default: cms.config.{ts,tsx,mts,js,jsx,mjs} in the site's `srcDir`) */
  config: z.string().optional(),
  /** Mount point for the admin panel (default: "/cms") */
  mountPoint: z.string().default(DEFAULT_MOUNT_POINT),
  /** Ship the admin and its API in `astro build`, `astro dev` always serves them (default: true for a Git backend, false for local storage) */
  admin: z.boolean().optional(),
  /** Storage backend configuration. See {@link StorageConfig}. */
  storage: storageSchema.default({ type: "local" }),
  /** Substitute the local filesystem backend during `astro dev`, even when a remote storage is configured (default: true) */
  localStorageInDev: z.boolean().optional(),
  /** The media libraries, see {@link MediaConfig}. */
  media: mediaSchema.prefault({}),
  /**
   * Admin panel language, and the default for its language switcher (default:
   * the language of the site's `i18n.defaultLocale` where the admin speaks it, else "en")
   */
  locale: localeSchema.optional(),
  /**
   * Multilingual content. Defaults to the site's own `i18n` setting in
   * `astro.config`, so a site that already declares `locales` and `defaultLocale`
   * needs nothing here.
   *
   * A collection marked `localized` in `cms.config` keeps every entry in a
   * locale directory (`src/content/posts/en/…`, the layout Astro's i18n recipe
   * recommends) and is edited language by language, with missing translations
   * surfaced in the listing. Pass `false` to turn multilingual content off.
   */
  i18n: z
    .union([
      z.strictObject({
        locales: z.array(z.string()).optional(),
        defaultLocale: z.string().optional(),
      }),
      z.literal(false),
    ])
    .optional(),
  /** How your host deploys the site and each draft branch. See {@link DeploymentsConfig}. */
  deployments: deploymentsSchema.prefault({}),
  /** Agentic AI assistant configuration. See {@link AiConfig}. */
  ai: aiSchema.optional(),
  /** Expose the CMS to agents running in the editor's browser. See {@link WebmcpConfig}. */
  webmcp: webmcpSchema.optional(),
  /**
   * Who editors turn to for what the CMS cannot do itself, such as adding a
   * file larger than the host accepts: an email address or a URL.
   */
  contact: z.string().optional(),
  /** The host's limits, detected from the adapter. See {@link PlatformConfig}. */
  platform: platformSchema.optional(),
  /** The access proxy in front of the site, whose identity every CMS request has to carry. See {@link AccessConfig}. */
  access: accessSchema.optional(),
  /** How long a sign-in lasts and how often it is confirmed. See {@link SessionConfig}. */
  session: sessionSchema.prefault({}),
  /** How a build fetches the Git LFS objects a checkout lacks. See {@link LfsConfig}. */
  lfs: lfsSchema.prefault({}),
});

export type CmsConfig = z.input<typeof cmsConfigSchema>;

/** {@link CmsConfig} as parsed, every static default applied. */
export type ParsedCmsConfig = z.output<typeof cmsConfigSchema>;
