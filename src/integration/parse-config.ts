import { existsSync } from "node:fs";
import { resolve } from "pathe";
import { z } from "astro/zod";
import { cmsConfigSchema, type CmsConfig, type ParsedCmsConfig } from "@/integration/config-schema";
import { mediaOriginError } from "@/shared/media";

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

/**
 * The config with every static default applied, or an error for one the
 * integration cannot run. With `devStorage`, local storage stands in for the
 * configured Git backend, whose credentials need not be set yet.
 */
export function parseConfig(
  input: CmsConfig,
  {
    rootDir,
    site,
    dev,
    devStorage,
  }: { rootDir: string; site: string | undefined; dev: boolean; devStorage: boolean },
): ParsedCmsConfig {
  validateNode();

  const result = cmsConfigSchema.safeParse(devStorage ? { ...input, storage: undefined } : input);

  if (!result.success) {
    throw new Error(`astronaut-cms: invalid config\n${z.prettifyError(result.error)}`);
  }

  const config = result.data;
  const { s3 } = config.media;
  // Local storage as configured, rather than standing in for a Git backend.
  const configuredLocal = config.storage.type === "local" && !devStorage;

  // Dev keeps the object store in its dev directory and never reaches the
  // bucket. That directory is reached through the dev file API, which only
  // exists where content is edited locally too.
  if (dev && s3 && !configuredLocal && config.localStorageInDev === false) {
    throw new Error(
      'astronaut-cms: media.s3 keeps its files in media.s3.devDirectory during "astro dev", which needs local storage. Remove localStorageInDev: false.',
    );
  }

  // On the origin of `site`, where the admin usually runs. The server checks the
  // origin the admin really runs on.
  const originError = s3 && site && mediaOriginError(s3.publicUrl, new URL(site).origin);

  if (originError) throw new Error(originError);

  // Local storage has no sign-in and runs in Node only, so it is never deployed.
  if (config.admin && configuredLocal) {
    throw new Error(
      "astronaut-cms: 'admin' needs a Git backend, local storage only serves the admin in \"astro dev\". Configure 'storage' or remove 'admin'.",
    );
  }

  if (config.config && !existsSync(resolve(rootDir, config.config))) {
    throw new Error(
      `CMS config file not found at "${resolve(rootDir, config.config)}" (specified as "${config.config}")`,
    );
  }

  return config;
}
