/**
 * `astronaut-cms media pull` and `push`: copies what one side is missing between the bucket and the dev directory.
 * A key is written once and named by its content, so a file on both sides under one hashed name is the same file.
 * Both directions are additive unless asked to delete, and a push deletes into the trash.
 */
import { openAsBlob } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join } from "pathe";
import type { ObjectStoreLibrary } from "@/server/media";
import { claimContent, hashFile, listFiles, writeAtomic } from "@/server/storage/files";
import { found } from "@/server/storage/types";
import { attemptAll } from "@/server/parallel";
import { inParallel } from "@/shared/parallel";
import { contentHashOf, hashedMediaPath } from "@/shared/media";

export type SyncDirection = "pull" | "push";

export interface SyncOptions {
  /** Delete a file the source side does not have. */
  delete: boolean;
  /** Rename a file a push refuses for its name to the name carrying its content hash. */
  rename: boolean;
  /** Plan the sync without carrying it out. */
  dryRun: boolean;
}

interface SyncPlan {
  /** Missing on the target. */
  copy: string[];
  /** Missing on the source, and deleted because `delete` is set. */
  remove: string[];
  /** Local files renamed to the name carrying their content hash. */
  renamed: [from: string, to: string][];
  /** On both sides under a name without a content hash, in different sizes. */
  differing: string[];
}

/**
 * The files of `local` a push may upload with their SHA-256. Every one it would, and every one claiming a
 * content hash, has to be named by its content, and is renamed where asked. `local` follows the renames.
 */
async function hashedFiles(
  directory: string,
  local: Set<string>,
  remote: ReadonlySet<string>,
  { rename, dryRun }: SyncOptions,
): Promise<{
  digests: Map<string, string>;
  refused: Set<string>;
  renamed: SyncPlan["renamed"];
  failures: string[];
}> {
  const digests = new Map<string, string>();
  const refused = new Set<string>();
  const renamed: SyncPlan["renamed"] = [];
  const candidates = [...local].filter((path) => !remote.has(path) || contentHashOf(path) !== null);
  const failures = await attemptAll(candidates.toSorted(), async (path) => {
    const file = join(directory, path);

    // Taken back once named right, a refused file still counting as present for `delete`.
    refused.add(path);

    const sha256 = await hashFile(file, "sha256");
    const named = hashedMediaPath(path, sha256);

    if (named !== path) {
      if (!rename) {
        throw new Error(
          `rename it to ${named} (or pass --rename) and update references to it in content by hand`,
        );
      }

      if (!dryRun) {
        // Claimed, so no file of other bytes already under that name is replaced.
        await claimContent(file, join(directory, named));
        await rm(file);
      }

      local.delete(path);
      local.add(named);
      renamed.push([path, named]);
    }

    refused.delete(path);
    digests.set(named, sha256);
  });

  return {
    digests,
    refused,
    renamed: renamed.toSorted(([a], [b]) => a.localeCompare(b)),
    failures,
  };
}

/** Streams one file from the bucket into the dev directory, never replacing a file created since planning. */
async function pullFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
): Promise<void> {
  await writeAtomic(join(directory, path), await library.download(path), { exclusive: true });
}

/** Uploads one file of the dev directory onto its key. */
async function pushFile(
  library: ObjectStoreLibrary,
  directory: string,
  path: string,
  sha256: string,
): Promise<void> {
  const body = await openAsBlob(join(directory, path));
  // Only the dev directory's stand-in presigns nothing, never the bucket.
  const { url, headers } = (await library.presign(path, { size: body.size, sha256 }))!;
  const response = await fetch(url, { method: "PUT", headers, body });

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
  const sizes = new Map((await library.listMedia()).map(({ path, size }) => [path, size]));
  const remote = new Set(sizes.keys());
  const listing = pull ? ((await found(listFiles(directory))) ?? []) : await listFiles(directory);
  const local = new Set(listing.filter((path) => library.admits(path)));
  const { digests, refused, renamed, failures } = pull
    ? { digests: new Map<string, string>(), refused: new Set<string>(), renamed: [], failures: [] }
    : await hashedFiles(directory, local, remote, options);
  const [source, target] = pull ? [remote, local] : [local, remote];
  // Content may still name a renamed file by its old name.
  const kept = new Set(renamed.map(([from]) => from));
  const unhashed = [...local.intersection(remote)].filter((path) => contentHashOf(path) === null);
  const differing = await inParallel(unhashed, async (path) =>
    (await stat(join(directory, path))).size === sizes.get(path) ? null : path,
  );
  const plan: SyncPlan = {
    copy: [...source.difference(target).difference(refused)].toSorted(),
    remove: options.delete ? [...target.difference(source).difference(kept)].toSorted() : [],
    renamed,
    differing: differing.filter((path) => path !== null).toSorted(),
  };
  // Content may need what a push would remove, in place of a file that did not get there.
  const withholdRemovals = (): void => {
    if (pull || failures.length === 0 || plan.remove.length === 0) return;

    failures.push(
      `removed nothing of ${plan.remove.length} files, since not every file was uploaded`,
    );
    plan.remove = [];
  };

  withholdRemovals();

  if (options.dryRun) return { plan, failures };

  failures.push(
    ...(await attemptAll(plan.copy, (path) =>
      pull
        ? pullFile(library, directory, path)
        : // A push copies only files it has hashed.
          pushFile(library, directory, path, digests.get(path)!),
    )),
  );
  withholdRemovals();
  // A push deletes into the trash, as the admin does.
  failures.push(
    ...(await attemptAll(plan.remove, (path) =>
      pull ? rm(join(directory, path)) : library.deleteMedia(path),
    )),
  );

  return { plan, failures };
}
