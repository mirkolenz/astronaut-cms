import { existsSync } from "node:fs";
import { join } from "pathe";
import type { CmsConfig } from "@/integration/types";
import { gatewayAddress } from "@/shared/ai";
import { mediaOriginError } from "@/shared/media";
import { isByok, storageType } from "@/integration/resolve-config";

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

/** An access proxy's keys have to come from where only the proxy can publish them. */
function validateAccess(access: CmsConfig["access"]): void {
  if (access?.type === "cloudflare") {
    if (URL.parse(`https://${access.teamDomain}`)?.host !== access.teamDomain) {
      throw new Error(
        `astronaut-cms: access.teamDomain must be a bare host such as "acme.cloudflareaccess.com", not "${access.teamDomain}".`,
      );
    }
  } else if (access?.type === "jwt" && URL.parse(access.jwksUrl)?.protocol !== "https:") {
    throw new Error(`astronaut-cms: access.jwksUrl must be an https URL, not "${access.jwksUrl}".`);
  }

  if (access && !access.audience) {
    throw new Error(
      "astronaut-cms: access.audience is required, or any token the proxy signs would do.",
    );
  }
}

/** A session has to last, while its access check may run on every request. */
function validateSession(session: CmsConfig["session"]): void {
  const { maxAgeSeconds, accessCheckSeconds } = session ?? {};

  if (maxAgeSeconds != null && !(Number.isInteger(maxAgeSeconds) && maxAgeSeconds > 0)) {
    throw new Error(
      `astronaut-cms: session.maxAgeSeconds must be a positive integer, not ${maxAgeSeconds}.`,
    );
  }

  if (
    accessCheckSeconds != null &&
    !(Number.isInteger(accessCheckSeconds) && accessCheckSeconds >= 0)
  ) {
    throw new Error(
      `astronaut-cms: session.accessCheckSeconds must be a non-negative integer, not ${accessCheckSeconds}.`,
    );
  }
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

  // On the origin of `site`, where the admin usually runs. The server checks the
  // origin the admin really runs on.
  const originError = site && mediaOriginError(s3.publicUrl, new URL(site).origin);

  if (originError) throw new Error(originError);

  if (s3.provider === "r2") {
    if (!s3.accountId)
      throw new Error("media.s3: 'accountId' is required for R2, for the S3 API endpoint.");
  } else if (!s3.endpoint) {
    throw new Error(
      "media.s3: 'endpoint' is required (e.g. 'https://s3.eu-central-1.amazonaws.com').",
    );
  }
}

/** Everything a Git backend has to declare before it can be reached. */
function validateStorage(storage: CmsConfig["storage"]): void {
  if (storage?.type === "github") {
    if (!storage.repo) throw new Error("GitHub storage: 'repo' is required (e.g., 'owner/repo').");

    if (!storage.clientId) {
      throw new Error("GitHub storage: 'clientId' is the GitHub App's client id.");
    }
  } else if (storage?.type === "gitlab") {
    if (!storage.project) {
      throw new Error("GitLab storage: 'project' is required (e.g., 'group/project').");
    }

    if (!storage.clientId) throw new Error("GitLab storage: 'clientId' is required for OAuth.");
  }
}

/**
 * Refuses a config the integration cannot run, before anything is resolved from
 * it: resolving assumes a complete one, and a field that is missing rather than
 * wrong would otherwise surface as a TypeError from deep inside the resolver.
 */
export function validateConfig(
  config: CmsConfig,
  {
    rootDir,
    site,
    dev,
    devStorage,
  }: { rootDir: string; site: string | undefined; dev: boolean; devStorage: boolean },
): void {
  validateNode();

  const configuredStorage = storageType(config);

  // Dev keeps the object store in its dev directory and never reaches the
  // bucket. That directory is reached through the dev file API, which only
  // exists where content is edited locally too.
  if (
    dev &&
    config.media?.s3 &&
    configuredStorage !== "local" &&
    config.localStorageInDev === false
  ) {
    throw new Error(
      'astronaut-cms: media.s3 keeps its files in media.s3.devDirectory during "astro dev", which needs local storage. Remove localStorageInDev: false.',
    );
  }

  validateS3(config, site);
  validateAi(config);
  validateAccess(config.access);
  validateSession(config.session);

  // Local storage has no sign-in and runs in Node only, so it is never deployed.
  if (config.admin && configuredStorage === "local") {
    throw new Error(
      "astronaut-cms: 'admin' needs a Git backend, local storage only serves the admin in \"astro dev\". Configure 'storage' or remove 'admin'.",
    );
  }

  // The effective storage, so the dev override skips OAuth-credential checks.
  validateStorage(devStorage ? undefined : config.storage);

  if (config.config && !existsSync(join(rootDir, config.config))) {
    throw new Error(
      `CMS config file not found at "${join(rootDir, config.config)}" (specified as "${config.config}")`,
    );
  }
}
