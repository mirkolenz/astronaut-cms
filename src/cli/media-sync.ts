/**
 * `astronaut-cms media pull` and `push`: moves object-store files between the
 * bucket the build reads and the dev directory `astro dev` reads, the only two
 * places they live. Both directions are additive unless asked otherwise: a
 * missing file is copied, a differing one is reported and left alone without
 * `overwrite`, and nothing is deleted without `delete`. A push uploads exactly
 * as the admin does, through the same signed terms and size limits, and
 * deletes into the trash.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "pathe";
import type { ObjectStoreLibrary } from "@/server/media";
import { listFiles } from "@/server/storage/files";
import { inParallel } from "@/server/parallel";
import { errorMessage } from "@/shared/errors";

export type SyncDirection = "pull" | "push";

export interface SyncOptions {
  /** Replace a file that differs on the target side. */
  overwrite: boolean;
  /** Delete a file the source side does not have. */
  delete: boolean;
  /** Plan the sync without carrying it out. */
  dryRun: boolean;
}

/** One side's view of a file: its size, and its MD5 where that side knows it. */
export interface SyncFile {
  size: number;
  md5?: string;
}

export interface SyncPlan {
  /** Missing on the target. */
  copy: string[];
  /** Differing, and replaced because `overwrite` is set. */
  replace: string[];
  /** Differing, and left alone. */
  conflicts: string[];
  /** Missing on the source, and deleted because `delete` is set. */
  remove: string[];
}

/** Equal sizes, and equal digests where both sides know one. */
const same = (a: SyncFile, b: SyncFile): boolean =>
  a.size === b.size && (a.md5 === undefined || b.md5 === undefined || a.md5 === b.md5);

/** What a sync from `source` to `target` does, in path order. */
export function planSync(
  source: ReadonlyMap<string, SyncFile>,
  target: ReadonlyMap<string, SyncFile>,
  options: Pick<SyncOptions, "overwrite" | "delete">,
): SyncPlan {
  const plan: SyncPlan = { copy: [], replace: [], conflicts: [], remove: [] };

  for (const [path, file] of [...source].toSorted(([a], [b]) => a.localeCompare(b))) {
    const existing = target.get(path);

    if (!existing) plan.copy.push(path);
    else if (!same(file, existing)) (options.overwrite ? plan.replace : plan.conflicts).push(path);
  }

  if (options.delete) {
    plan.remove = [...target.keys()].filter((path) => !source.has(path)).toSorted();
  }

  return plan;
}

/**
 * The entity tag as an MD5 digest, which it is for an object uploaded in one
 * piece, and undefined for any other (multipart, encrypted). MD5 only because
 * that is what the store reports for free in its listing: it detects a change,
 * it secures nothing.
 */
function md5Of(etag: string | undefined): string | undefined {
  if (!etag) return undefined;

  try {
    const digest = Uint8Array.fromHex(etag);

    return digest.length === 16 ? digest.toHex() : undefined;
  } catch {
    return undefined;
  }
}

async function md5(file: string): Promise<string> {
  const hash = createHash("md5");

  for await (const chunk of createReadStream(file)) hash.update(chunk);

  return hash.digest("hex");
}

/**
 * The library files under `directory`, keyed by library path, by size alone.
 * A file is only hashed where that decides something: its counterpart has
 * the same size and a digest to compare against.
 */
async function localFiles(
  directory: string,
  library: ObjectStoreLibrary,
  remote: ReadonlyMap<string, SyncFile>,
): Promise<Map<string, SyncFile>> {
  const files = new Map<string, SyncFile>();

  await inParallel(
    (await listFiles(directory)).filter((path) => library.admits(path)),
    async (path) => {
      const file = join(directory, path);
      const { size } = await stat(file);
      const counterpart = remote.get(path);

      files.set(path, {
        size,
        md5: counterpart?.md5 && counterpart.size === size ? await md5(file) : undefined,
      });
    },
  );

  return files;
}

async function remoteFiles(library: ObjectStoreLibrary): Promise<Map<string, SyncFile>> {
  const files = await library.listMedia();

  return new Map(files.map(({ path, size, version }) => [path, { size, md5: md5Of(version) }]));
}

/** Runs one step per path, and names each one that failed rather than stopping at the first. */
async function each(paths: string[], step: (path: string) => Promise<void>): Promise<string[]> {
  const failures: string[] = [];

  await inParallel(paths, async (path) => {
    try {
      await step(path);
    } catch (err) {
      failures.push(`${path}: ${errorMessage(err)}`);
    }
  });

  return failures;
}

/** Copies one file from the bucket into the dev directory. */
async function pullFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
): Promise<void> {
  const target = join(directory, path);

  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await library.download(path));
}

/** Uploads one file of the dev directory as the admin would. */
async function pushFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
  overwrite: boolean,
): Promise<void> {
  const bytes = await readFile(join(directory, path));
  const ticket = await library.beginUpload(path, bytes.byteLength, overwrite);
  const response = await fetch(ticket.url, { method: "PUT", headers: ticket.headers, body: bytes });

  if (!response.ok) throw new Error(`upload failed (${response.status})`);
}

/**
 * Plans a sync between the library and its dev directory, and carries it out
 * unless `dryRun`. Returns the plan and every failed step.
 */
export async function syncMedia(
  direction: SyncDirection,
  library: ObjectStoreLibrary,
  directory: string,
  options: SyncOptions,
): Promise<{ plan: SyncPlan; failures: string[] }> {
  const remote = await remoteFiles(library);
  const local = await localFiles(directory, library, remote);
  const plan =
    direction === "pull" ? planSync(remote, local, options) : planSync(local, remote, options);

  if (options.dryRun) return { plan, failures: [] };

  const writes = [...plan.copy, ...plan.replace];
  const replaced = new Set(plan.replace);
  const failures =
    direction === "pull"
      ? [
          ...(await each(writes, (path) => pullFile(library, directory, path))),
          ...(await each(plan.remove, (path) => rm(join(directory, path)))),
        ]
      : [
          ...(await each(writes, (path) => pushFile(library, directory, path, replaced.has(path)))),
          // Into the trash, as the admin deletes, so a mistaken push is undone from there.
          ...(await each(plan.remove, (path) => library.deleteMedia(path))),
        ];

  return { plan, failures };
}
