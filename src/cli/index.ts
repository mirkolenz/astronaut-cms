#!/usr/bin/env node
/**
 * The `astronaut-cms` command. It reads the site's `astro.config` for the CMS
 * config and the project's `.env` files for the credential, as a build does.
 */
import { parseArgs } from "node:util";
import { join, resolve } from "pathe";
import { loadEnv, runnerImport } from "vite";
import type { AstroUserConfig } from "astro";
import type { CmsIntegration } from "@/integration/index";
import { resolveClientMedia, resolveMediaServer } from "@/integration/resolve-config";
import { parseConfig } from "@/integration/parse-config";
import { S3Store, s3Credentials } from "@/media/s3-store";
import { ObjectStoreLibrary } from "@/server/media";
import { syncMedia, type SyncDirection, type SyncOptions } from "@/cli/media-sync";
import { findConfig } from "@/integration/config-files";
import { errorMessage } from "@/shared/errors";

const USAGE = `Usage: astronaut-cms media <pull|push> [options]

  pull         Copy the bucket's files into media.s3.devDirectory
  push         Upload the dev directory's files into the bucket

Options:
  --dry-run    Show what would change, change nothing
  --overwrite  Replace files that differ on the target side
  --delete     Delete files the source side does not have (push moves them to the trash)
  --root       Project root (default: the current directory)`;

const isCms = (value: unknown): value is CmsIntegration =>
  typeof value === "object" &&
  value !== null &&
  "name" in value &&
  value.name === "astronaut-cms" &&
  "config" in value;

async function loadCmsConfig(root: string): Promise<CmsIntegration["config"]> {
  const file = findConfig(root, "astro.config");

  if (!file) throw new Error(`No astro.config found in ${root}.`);

  const { module } = await runnerImport<{ default: AstroUserConfig }>(file, {
    root,
    configFile: false,
    logLevel: "error",
  });
  const cms = (module.default.integrations ?? []).flat(Infinity).find(isCms);

  if (!cms) throw new Error(`${file} does not use the astronaut-cms integration.`);

  return cms.config;
}

async function media(
  direction: SyncDirection,
  root: string,
  options: SyncOptions,
): Promise<number> {
  // Like `astro dev`, the media commands reach no backend, whose credentials need not be set.
  const { media } = parseConfig(await loadCmsConfig(root), {
    rootDir: root,
    site: undefined,
    dev: false,
    devStorage: true,
  });
  const { s3 } = media;
  const server = resolveMediaServer(media);
  const library = resolveClientMedia(media, false).s3;

  if (!s3 || !server || !library) throw new Error("The CMS config has no media.s3 library.");

  // Astro's precedence: the process environment over `.env` files.
  const env = { ...loadEnv("production", root, ""), ...process.env };
  const store = new S3Store(
    server.s3,
    s3Credentials((name) => env[name]),
  );
  const { plan, failures } = await syncMedia(
    direction,
    new ObjectStoreLibrary(store, server, library),
    join(root, s3.devDirectory),
    options,
  );
  const lines = [
    ...plan.copy.map((path) => `+ ${path}`),
    ...plan.replace.map((path) => `~ ${path}`),
    ...plan.remove.map((path) => `- ${path}`),
    ...plan.conflicts.map((path) => `! ${path} (differs, pass --overwrite to replace)`),
    ...plan.unverified.map(
      (path) => `? ${path} (same size, contents not comparable, pass --overwrite to replace)`,
    ),
  ];

  console.log(lines.length ? lines.join("\n") : "Already in sync.");

  if (options.dryRun) console.log("Dry run, nothing changed.");

  for (const failure of failures) console.error(`failed: ${failure}`);

  return failures.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
      root: { type: "string", default: "." },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, direction] = positionals;

  if (values.help || command !== "media" || (direction !== "pull" && direction !== "push")) {
    console.log(USAGE);

    return values.help ? 0 : 1;
  }

  return media(direction, resolve(values.root), {
    dryRun: values["dry-run"],
    overwrite: values.overwrite,
    delete: values.delete,
  });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(`astronaut-cms: ${errorMessage(err)}`);
  process.exitCode = 1;
}
