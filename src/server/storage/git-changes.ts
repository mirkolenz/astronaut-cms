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
import { rm } from "node:fs/promises";
import { join } from "pathe";
import {
  globEntry,
  globRoots,
  type ChangeKind,
  type CollectionManifest,
  type FileChange,
} from "@/shared/types";
import { mediaLibraries, mediaLibrary, type ClientMediaConfig } from "@/shared/media";
import { stripMediaPrefix } from "@/shared/paths";
import { libraryPathIssue } from "@/shared/validation";
import { inParallel } from "@/server/parallel";
import { assertWithinBase } from "@/server/storage/paths";
import { isErrnoCode } from "@/server/storage/types";

const run = promisify(execFile);

// A status names every pending file, so its ceiling is generous.
const MAX_OUTPUT = 32 * 1024 * 1024;

// A patch past this is no review aid, so the file is listed without one, as the providers do.
const MAX_PATCH = 1024 * 1024;

// Paths are matched literally, so a media name holding `*`, `?` or `[` names only itself.
async function git(rootDir: string, args: string[], maxBuffer = MAX_OUTPUT): Promise<string> {
  const { stdout } = await run("git", ["--literal-pathspecs", ...args], {
    cwd: rootDir,
    maxBuffer,
  });

  return stdout;
}

/** Whether a failed git command exited with `code`, which `execFile` reports as the error's own `code`. */
const exitedWith = (error: unknown, code: number): error is Error & { stdout: string } =>
  isErrnoCode(error, code) && "stdout" in error;

/**
 * One file's patch, none where it is too large to show. `git diff --no-index`,
 * used for untracked files, exits 1 precisely when it found a difference, which
 * is the normal case. Any other failure is a real one.
 */
async function patchOf(rootDir: string, entry: StatusEntry): Promise<string | undefined> {
  const paths = entry.untracked
    ? ["--no-index", "--", "/dev/null", entry.path]
    : ["--", entry.path];

  try {
    return (
      (await git(rootDir, ["diff", "--no-ext-diff", "--no-color", ...paths], MAX_PATCH)) ||
      undefined
    );
  } catch (error) {
    if (exitedWith(error, 1)) return error.stdout || undefined;

    if (isErrnoCode(error, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) return undefined;

    throw error;
  }
}

/**
 * The project's position inside the repository (`""` at its root), or null when
 * there is no repository, which git reports as exit status 128. Porcelain paths
 * are repository-relative while the rest of the CMS is project-relative, so this
 * prefix is what translates between them.
 */
async function repositoryPrefix(rootDir: string): Promise<string | null> {
  try {
    return (await git(rootDir, ["rev-parse", "--show-prefix"])).trim();
  } catch (error) {
    if (exitedWith(error, 128)) return null;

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
  prefix: string,
): Promise<StatusEntry[]> {
  if (paths.length === 0) return [];

  // `--untracked-files=all` is what keeps a newly created directory from
  // collapsing into a single `?? dir/` record: the changeset has to name the
  // files it contains, both to show them and to delete them when discarding.
  return parseStatus(
    await git(rootDir, ["status", "--porcelain=v1", "-z", "-uall", "--", ...paths]),
    prefix,
  ).filter(({ path }) => includes(path));
}

/** Unstaged changes to the managed paths, in the shape the git backends report. */
export async function readChanges(rootDir: string, paths: ManagedPaths): Promise<FileChange[]> {
  const prefix = await repositoryPrefix(rootDir);

  // Outside a repository there is no committed state to compare against, so
  // nothing counts as pending.
  if (prefix === null) return [];

  const entries = await readStatus(rootDir, paths, prefix);

  return inParallel(entries, async (entry) => ({
    path: entry.path,
    kind: entry.kind,
    patch: await patchOf(rootDir, entry),
  }));
}

/** Restores every managed path to its staged state, deleting files that were newly added. */
export async function discardChanges(rootDir: string, paths: ManagedPaths): Promise<void> {
  const prefix = await repositoryPrefix(rootDir);

  if (prefix === null) return;

  const entries = await readStatus(rootDir, paths, prefix);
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
