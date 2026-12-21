#!/usr/bin/env node
/** The `astronaut-cms` command, reading the CMS config from `astro.config` and the credential from `.env` as a build does. */
import { parseArgs } from "node:util";
import { join, resolve } from "pathe";
import { loadEnv, runnerImport } from "vite";
import type { AstroUserConfig } from "astro";
import type { CmsIntegration } from "@/integration/index";
import { resolveClientMedia, resolveMediaServer } from "@/integration/resolve-config";
import { parseConfig } from "@/integration/parse-config";
import type { ParsedCmsConfig } from "@/integration/config-schema";
import { ObjectStoreLibrary } from "@/server/media";
import { syncMedia, type SyncDirection, type SyncOptions } from "@/cli/media-sync";
import { optimizeLibrary } from "@/cli/media-optimize";
import { findConfig } from "@/integration/config-files";
import { errorMessage } from "@/shared/errors";
import { formatBytes } from "@/shared/media";

const USAGE = `Usage: astronaut-cms media <pull|push|optimize> [options]

  pull         Copy the bucket's files the dev directory lacks into media.s3.devDirectory
  push         Upload the dev directory's files the bucket lacks, each named by its content hash
  optimize     Re-encode the repository library's images in place, as media.repo.optimizeImages
               reshapes an upload, keeping their names and formats

Options:
  --dry-run    Show what would change, change nothing
  --delete     Delete files the source side does not have (push moves them to the trash)
  --rename     Rename local files to their content-hashed names (push only)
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

/** The media config, parsed as for a build. No backend is reached, so its credentials need not be set. */
async function loadMedia(root: string): Promise<ParsedCmsConfig["media"]> {
  const { media } = parseConfig(await loadCmsConfig(root), {
    rootDir: root,
    site: undefined,
    dev: false,
    devStorage: true,
  });

  return media;
}

async function optimizeCommand(root: string, dryRun: boolean): Promise<number> {
  const { repo } = resolveClientMedia(await loadMedia(root), false);

  if (!repo.imageOptimization) {
    throw new Error("media.repo.optimizeImages is false, so there is nothing to optimize.");
  }

  const { images, failures } = await optimizeLibrary(
    join(root, repo.directory),
    repo.extensions,
    repo.imageOptimization,
    dryRun,
  );
  const before = images.reduce((sum, image) => sum + image.before, 0);
  const after = images.reduce((sum, image) => sum + image.after, 0);

  for (const { path, before, after } of images) {
    console.log(`~ ${path} (${formatBytes(before)} to ${formatBytes(after)})`);
  }

  console.log(
    images.length
      ? `${images.length} images, ${formatBytes(before)} to ${formatBytes(after)}.`
      : "Every image is optimized already.",
  );

  if (dryRun) console.log("Dry run, nothing changed.");

  for (const failure of failures) console.error(`failed: ${failure}`);

  return failures.length ? 1 : 0;
}

async function syncCommand(
  direction: SyncDirection,
  root: string,
  options: SyncOptions,
): Promise<number> {
  const media = await loadMedia(root);
  const { s3 } = media;
  const server = resolveMediaServer(media);
  const library = resolveClientMedia(media, false).s3;

  if (!s3 || !server || !library) throw new Error("The CMS config has no media.s3 library.");

  // Astro's precedence: the process environment over `.env` files.
  const env = { ...loadEnv("production", root, ""), ...process.env };
  const { plan, failures } = await syncMedia(
    direction,
    ObjectStoreLibrary.open(server, library, (name) => env[name]),
    join(root, s3.devDirectory),
    options,
  );
  const lines = [
    ...plan.renamed.map(([from, to]) => `~ ${from} -> ${to}`),
    ...plan.copy.map((path) => `+ ${path}`),
    ...plan.remove.map((path) => `- ${path}`),
    ...plan.differing.map((path) => `! ${path} differs in size, neither side is changed`),
  ];

  if (lines.length) console.log(lines.join("\n"));
  else if (!failures.length) console.log("Already in sync.");

  if (plan.renamed.length) console.log("Update references to renamed files in content by hand.");

  if (options.dryRun) console.log("Dry run, nothing changed.");

  for (const failure of failures) console.error(`failed: ${failure}`);

  return failures.length ? 1 : 0;
}

const ACTIONS = ["pull", "push", "optimize"] as const;

const isAction = (action: string | undefined): action is (typeof ACTIONS)[number] =>
  ACTIONS.some((known) => known === action);

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
      rename: { type: "boolean", default: false },
      root: { type: "string", default: "." },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, action] = positionals;
  const root = resolve(values.root);

  if (values.help || command !== "media" || !isAction(action)) {
    console.log(USAGE);

    return values.help ? 0 : 1;
  }

  if (action === "optimize") return optimizeCommand(root, values["dry-run"]);

  if (action === "pull" && values.rename) throw new Error("--rename only applies to push.");

  return syncCommand(action, root, {
    dryRun: values["dry-run"],
    delete: values.delete,
    rename: values.rename,
  });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(`astronaut-cms: ${errorMessage(err)}`);
  process.exitCode = 1;
}
