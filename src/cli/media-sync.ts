/**
 * `astronaut-cms media pull` and `push`: moves object-store files between the bucket and the dev directory.
 * Both directions are additive unless asked otherwise, and a push deletes into the trash.
 */
import { openAsBlob } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join } from "pathe";
import type { ObjectStoreLibrary } from "@/server/media";
import { listFiles, md5File, writeAtomic } from "@/server/storage/files";
import { found, isErrnoCode } from "@/server/storage/types";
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

/** One side's view of a file: its size, and its MD5 where known. */
interface SyncFile {
  size: number;
  md5?: string;
}

interface SyncPlan {
  /** Missing on the target. */
  copy: string[];
  /** Differing, and replaced because `overwrite` is set. */
  replace: string[];
  /** Differing, and left alone. */
  conflicts: string[];
  /** Of equal size, without digests on both sides to compare, and left alone. */
  unverified: string[];
  /** Missing on the source, and deleted because `delete` is set. */
  remove: string[];
}

function compare(a: SyncFile, b: SyncFile): "same" | "differs" | "unknown" {
  if (a.size !== b.size) return "differs";

  if (a.md5 === undefined || b.md5 === undefined) return "unknown";

  return a.md5 === b.md5 ? "same" : "differs";
}

/** What a sync from `source` to `target` does, in path order. */
export function planSync(
  source: ReadonlyMap<string, SyncFile>,
  target: ReadonlyMap<string, SyncFile>,
  options: Pick<SyncOptions, "overwrite" | "delete">,
): SyncPlan {
  const plan: SyncPlan = { copy: [], replace: [], conflicts: [], unverified: [], remove: [] };

  for (const [path, file] of [...source].toSorted(([a], [b]) => a.localeCompare(b))) {
    const existing = target.get(path);
    const outcome = existing && compare(file, existing);

    if (!outcome) plan.copy.push(path);
    else if (outcome === "differs") (options.overwrite ? plan.replace : plan.conflicts).push(path);
    else if (outcome === "unknown") (options.overwrite ? plan.replace : plan.unverified).push(path);
  }

  if (options.delete) {
    plan.remove = [...target.keys()].filter((path) => !source.has(path)).toSorted();
  }

  return plan;
}

/** The entity tag as an MD5 digest, which it is for an object uploaded in one piece. Detects change only. */
function md5Of(etag: string | undefined): string | undefined {
  if (!etag) return undefined;

  try {
    const digest = Uint8Array.fromHex(etag);

    return digest.length === 16 ? digest.toHex() : undefined;
  } catch {
    return undefined;
  }
}

/** Sizes by library path, hashing a file only where its counterpart has the same size and a digest. */
async function localFiles(
  directory: string,
  paths: string[],
  library: ObjectStoreLibrary,
  remote: ReadonlyMap<string, SyncFile>,
): Promise<Map<string, SyncFile>> {
  const files = new Map<string, SyncFile>();

  await inParallel(
    paths.filter((path) => library.admits(path)),
    async (path) => {
      const file = join(directory, path);
      const { size } = await stat(file);
      const counterpart = remote.get(path);

      files.set(path, {
        size,
        md5: counterpart?.md5 && counterpart.size === size ? await md5File(file) : undefined,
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

/** Streams one file from the bucket into the dev directory, a new one never replacing a file created since planning. */
async function pullFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
  overwrite: boolean,
): Promise<void> {
  try {
    await writeAtomic(join(directory, path), await library.download(path), {
      exclusive: !overwrite,
    });
  } catch (error) {
    if (isErrnoCode(error, "EEXIST"))
      throw new Error("created locally after planning, pass --overwrite");

    throw error;
  }
}

/** Uploads one file of the dev directory as the admin would. */
async function pushFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
  overwrite: boolean,
): Promise<void> {
  const body = await openAsBlob(join(directory, path));
  const ticket = await library.beginUpload(path, body.size, overwrite);
  const response = await fetch(ticket.url, { method: "PUT", headers: ticket.headers, body });

  await response.body?.cancel();

  if (!response.ok) throw new Error(`upload failed (${response.status})`);
}

/**
 * Plans a sync between the library and its dev directory, and carries it out unless `dryRun`.
 * A push needs the directory to exist, so a missing one never plans deletions.
 */
export async function syncMedia(
  direction: SyncDirection,
  library: ObjectStoreLibrary,
  directory: string,
  options: SyncOptions,
): Promise<{ plan: SyncPlan; failures: string[] }> {
  const pull = direction === "pull";
  const remote = await remoteFiles(library);
  const listing = pull ? ((await found(listFiles(directory))) ?? []) : await listFiles(directory);
  const local = await localFiles(directory, listing, library, remote);
  const plan = pull ? planSync(remote, local, options) : planSync(local, remote, options);

  if (options.dryRun) return { plan, failures: [] };

  const replaced = new Set(plan.replace);
  const write = pull ? pullFile : pushFile;
  const failures = [
    ...(await each([...plan.copy, ...plan.replace], (path) =>
      write(library, directory, path, replaced.has(path)),
    )),
    // A push deletes into the trash, as the admin does.
    ...(await each(plan.remove, (path) =>
      pull ? rm(join(directory, path)) : library.deleteMedia(path),
    )),
  ];

  return { plan, failures };
}
