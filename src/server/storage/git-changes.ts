/**
 * Git-backed changeset for the local (dev) storage backend.
 *
 * The remote backends get their changeset for free: everything on the user's
 * draft branch is pending, and publishing merges it. Local storage writes
 * straight into the working tree, so the equivalent comes from git itself: what
 * the working tree holds beyond the index. The index is the developer's own
 * checkpoint, so whatever they staged is theirs, and neither listed nor
 * discarded. Every command is scoped to the paths the CMS manages (collection
 * directories, file-collection files, the media directory), so a discard can
 * never touch the developer's source edits either.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "pathe";
import {
  globEntry,
  globRoots,
  type ChangeDetail,
  type ChangeKind,
  type CollectionManifest,
  type FileChange,
  type ReviewFile,
} from "@/shared/types";
import { mediaLibraries, mediaLibrary, type ClientMediaConfig } from "@/shared/media";
import { stripMediaPrefix } from "@/shared/paths";
import { libraryPathIssue } from "@/shared/validation";
import { assertWithinBase } from "@/server/storage/paths";
import { isErrnoCode } from "@/server/storage/types";
import { assertReviewed, MAX_REVIEW_BYTES, reviewFile } from "@/server/storage/base";
import { HttpError } from "@/server/errors";

const run = promisify(execFile);

// A status names every pending file, so its ceiling is generous.
const MAX_OUTPUT = 32 * 1024 * 1024;

// Paths are matched literally, so a media name holding `*`, `?` or `[` names only itself.
async function git(rootDir: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["--literal-pathspecs", ...args], {
    cwd: rootDir,
    maxBuffer: MAX_OUTPUT,
  });

  return stdout;
}

/**
 * The project's position inside the repository (`""` at its root), or null when
 * there is no repository, which git reports as exit status 128. Porcelain paths
 * are repository-relative while the rest of the CMS is project-relative, so this
 * prefix is what translates between them.
 */
async function repositoryPrefix(rootDir: string): Promise<string | null> {
  try {
    return (await git(rootDir, ["rev-parse", "--show-prefix"])).trimEnd();
  } catch (error) {
    if (isErrnoCode(error, 128)) return null;

    throw error;
  }
}

// The working-tree column of a status record, which compares against the index.
// Git only detects renames between HEAD and the index, so none shows here.
function toKind(worktree: string): ChangeKind {
  if (worktree === "?") return "added";
  if (worktree === "D") return "deleted";

  return "modified";
}

interface StatusEntry {
  path: string;
  kind: ChangeKind;
  untracked: boolean;
}

/**
 * Parses `git status --porcelain=v1 -z`: NUL-terminated records of `XY <path>`,
 * where a staged rename or copy is followed by a second record holding the old
 * path. Only records whose working tree differs from the index are kept, since
 * whatever the developer staged is theirs. Paths are made project-relative by
 * stripping the repository prefix.
 */
function parseStatus(stdout: string, prefix: string): StatusEntry[] {
  const records = stdout.split("\0").filter(Boolean).values();
  const entries: StatusEntry[] = [];
  const strip = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);

  for (const record of records) {
    const [staged = " ", worktree = " "] = record;

    if (staged === "R" || staged === "C") records.next();
    if (worktree === " ") continue;

    entries.push({
      path: strip(record.slice(3)),
      kind: toKind(worktree),
      untracked: worktree === "?",
    });
  }

  return entries;
}

async function readStatus(
  rootDir: string,
  { paths, includes }: ManagedPaths,
): Promise<StatusEntry[]> {
  if (paths.length === 0) return [];

  const prefix = await repositoryPrefix(rootDir);

  // Outside a repository there is no committed state to compare against, so
  // nothing counts as pending.
  if (prefix === null) return [];

  // `--untracked-files=all` is what keeps a newly created directory from
  // collapsing into a single `?? dir/` record: the changeset has to name the
  // files it contains, both to show them and to delete them when discarding.
  return parseStatus(
    await git(rootDir, ["status", "--porcelain=v1", "-z", "-uall", "--", ...paths]),
    prefix,
  ).filter(({ path }) => includes(path));
}

/**
 * Unstaged changes to the managed paths, in the shape the git backends report.
 * Each version is the working-tree blob id, so any later edit changes the digest.
 */
export async function readChanges(rootDir: string, paths: ManagedPaths): Promise<FileChange[]> {
  const entries = await readStatus(rootDir, paths);
  const present = entries.filter(({ kind }) => kind !== "deleted").map(({ path }) => path);
  const ids = present.length
    ? (await git(rootDir, ["hash-object", "--", ...present])).split("\n")
    : [];
  const versions = new Map(present.map((path, index) => [path, ids[index]]));

  return entries.map(({ path, kind }) => ({ path, kind, version: versions.get(path) }));
}

/** The staged and working-tree versions of one pending file, as the editor reviewed it. */
export async function readChangeDetail(
  rootDir: string,
  paths: ManagedPaths,
  path: string,
  digest: string,
): Promise<ChangeDetail> {
  const changes = await readChanges(rootDir, paths);
  await assertReviewed(changes, digest);
  const change = changes.find((entry) => entry.path === path);

  if (!change) throw new HttpError("This file is outside the changes being reviewed.", "notFound");

  const [before, after] = await Promise.all([
    change.kind === "added" ? undefined : stagedFile(rootDir, path),
    change.kind === "deleted" ? undefined : worktreeFile(rootDir, path),
  ]);

  return { before, after };
}

async function stagedFile(rootDir: string, path: string): Promise<ReviewFile> {
  // `./` makes the index path relative to the project rather than the repository.
  const object = `:./${path}`;
  const size = Number(await git(rootDir, ["cat-file", "-s", object]));

  if (size > MAX_REVIEW_BYTES) return { size };

  const { stdout } = await run("git", ["cat-file", "blob", object], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: MAX_REVIEW_BYTES,
  });

  return reviewFile(stdout);
}

async function worktreeFile(rootDir: string, path: string): Promise<ReviewFile> {
  const file = join(rootDir, path);
  assertWithinBase(file, rootDir);
  const { size } = await stat(file);

  return size > MAX_REVIEW_BYTES ? { size } : reviewFile(await readFile(file));
}

/** Restores every managed path to its staged state, deleting files that were newly added. */
export async function discardChanges(
  rootDir: string,
  paths: ManagedPaths,
  digest: string,
): Promise<void> {
  await assertReviewed(await readChanges(rootDir, paths), digest);

  const entries = await readStatus(rootDir, paths);
  const tracked = entries.filter((entry) => !entry.untracked);
  const untracked = entries.filter((entry) => entry.untracked);

  if (tracked.length > 0) {
    await git(rootDir, ["restore", "--worktree", "--", ...tracked.map((entry) => entry.path)]);
  }

  await Promise.all(
    untracked.map((entry) => {
      const filePath = join(rootDir, entry.path);
      assertWithinBase(filePath, rootDir);

      // `force` so a file that vanished between the status and here (a save, a
      // watcher, a second discard) does not abort the rest of the discard.
      return rm(filePath, { force: true });
    }),
  );
}

export interface ManagedPaths {
  paths: string[];
  includes: (path: string) => boolean;
}

/** Git scans literal roots. Only files the CMS actually manages may be discarded. */
export function managedPaths(options: {
  media: ClientMediaConfig;
  collections: CollectionManifest;
}): ManagedPaths {
  const { media, collections } = options;
  const libraries = mediaLibraries(media).map((id) => mediaLibrary(media, id));
  const paths = new Set(libraries.flatMap(({ directory }) => directory || []));
  const entries = Object.values(collections);

  for (const col of entries) {
    if (col.loaderFileName) {
      paths.add(col.loaderFileName);
      continue;
    }

    for (const { path } of globRoots(col)) {
      if (!path) {
        throw new Error(
          `astronaut-cms: collection "${col.name}" reads from the project root, which local storage cannot edit. Give its glob() loader a base directory.`,
        );
      }

      paths.add(path);
    }
  }

  return {
    paths: [...paths],
    includes: (path) =>
      entries.some((col) =>
        col.loaderFileName ? path === col.loaderFileName : globEntry(col, path) !== null,
      ) ||
      libraries.some(({ directory, extensions }) => {
        const file = directory && stripMediaPrefix(path, directory);

        return !!file && libraryPathIssue(file, extensions) === null;
      }),
  };
}
