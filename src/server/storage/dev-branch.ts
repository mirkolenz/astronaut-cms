/**
 * What `astro dev` has in place of the remote repository, for as long as the server runs: the draft is the
 * working tree, and what is published a git tree of the managed files, taken as the server starts.
 * Trees are written through an index of its own, so the developer's index, HEAD and refs stay untouched.
 */
import { execFile } from "node:child_process";
import { copyFile, mkdir, rm, stat, utimes } from "node:fs/promises";
import { promisify } from "node:util";
import { join, resolve } from "pathe";
import {
  changedPaths,
  globEntry,
  globRoots,
  type ChangeKind,
  type CollectionManifest,
  type FileChange,
} from "@/shared/types";
import type { ClientMediaConfig } from "@/shared/media";
import { isWithinDir, stripMediaPrefix } from "@/shared/paths";
import { libraryPathIssue } from "@/shared/validation";
import { limiter } from "@/shared/parallel";
import { slugify } from "@/shared/url";
import { found } from "@/server/storage/types";
import type { BranchOptions } from "@/server/storage/base";

const run = promisify(execFile);

const KINDS: Partial<Record<string, ChangeKind>> = { A: "added", D: "deleted", R: "renamed" };

/** Paths as `-z --stdin` reads them. */
const nulTerminated = (paths: readonly string[]): string =>
  paths.map((path) => `${path}\0`).join("");

/** What of the project the CMS manages. */
export interface ManagedContent {
  media: ClientMediaConfig;
  collections: CollectionManifest;
}

export class DevBranch {
  /** The tree of the published files. */
  published = "";
  /** The messages of the writes since publishing, as a Git backend's draft commits carry them. */
  messages: string[] = [];
  /** When the site was last published, which starts its build. */
  publishedAt = 0;
  /** The last build of the draft. */
  built?: { tree: string; since: number };
  /** The editor, as git names them. */
  login = "local";

  readonly rootDir: string;
  readonly managed: ManagedPaths;
  /** The writes under way, and when the last one ended. */
  private writing = 0;
  private wroteAt = 0;
  private readonly writes = limiter(1);
  private readonly env: NodeJS.ProcessEnv;
  /** The route serving a blob a review names. */
  private readonly blobRoute: string;
  private readonly builds: BranchOptions["builds"];
  /** The blob of each published file. */
  private files = new Map<string, string>();
  /** A snapshot waiting for its turn. */
  private queued?: Promise<string>;
  /** One use of the index at a time. */
  private readonly exclusively = limiter(1);

  private constructor(
    rootDir: string,
    managed: ManagedPaths,
    env: NodeJS.ProcessEnv,
    blobRoute: string,
    builds: BranchOptions["builds"],
  ) {
    this.rootDir = rootDir;
    this.managed = managed;
    this.env = env;
    this.blobRoute = blobRoute;
    this.builds = builds;
  }

  /** Publishes the project as it is, keeping the index in `directory`, which is wiped. */
  static async open(
    rootDir: string,
    content: ManagedContent,
    {
      blobRoute,
      builds,
      directory,
    }: Pick<BranchOptions, "builds"> & { blobRoute: string; directory: string },
  ): Promise<DevBranch> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const branch = new DevBranch(rootDir, managedPaths(content), env, blobRoute, builds);
    // The developer's index, asked for before the environment names another one.
    const source = await branch.git(["rev-parse", "--git-path", "index"]).catch(() => null);
    const index = join(directory, "index");

    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    env.GIT_INDEX_FILE = index;

    if (source === null) {
      // Outside a repository one of its own stands in, leaving the project as it is.
      Object.assign(env, { GIT_DIR: join(directory, "git"), GIT_WORK_TREE: rootDir });
      await branch.git(["init", "--quiet"]);
    } else {
      await branch.seed(resolve(rootDir, source.trim()), index);
    }

    branch.login = slugify(await branch.git(["config", "user.name"]).catch(() => "")) || "local";
    await branch.assign(await branch.snapshot());

    return branch;
  }

  /** Starts from the developer's index, so only files changed since it was written are hashed. */
  private async seed(source: string, index: string): Promise<void> {
    const stats = await found(stat(source));

    if (!stats) return;

    await copyFile(source, index);
    // Git compares contents of files as new as its index, which a newer copy would skip.
    await utimes(index, stats.atime, stats.mtime);

    // The trees hold managed files only, and an unmerged one of the others would fail to be written.
    const top = (await this.git(["rev-parse", "--show-cdup"])).trim() || ".";
    const tracked = await this.records(["ls-files", "-z", "--cached", "--", top]);
    const others = tracked.filter((path) => !this.managed.includes(path));

    await this.git(["update-index", "--force-remove", "-z", "--stdin"], nulTerminated(others));
  }

  // Paths are matched literally, so a media name holding `*`, `?` or `[` names only itself.
  private async exec(args: string[], input?: string): Promise<Buffer> {
    const command = run("git", ["--literal-pathspecs", ...args], {
      cwd: this.rootDir,
      env: this.env,
      encoding: "buffer",
      maxBuffer: Infinity,
    });

    command.child.stdin?.end(input);

    return (await command).stdout;
  }

  /** Keep each version check and its write together across requests sharing this working tree. */
  write<T>(task: () => Promise<T>): Promise<T> {
    return this.tracked(() => this.writes(task));
  }

  /** Runs a write to any local file, which counts for {@link wroteWithin} once it succeeded. */
  async tracked<T>(task: () => Promise<T>): Promise<T> {
    this.writing++;

    try {
      const result = await task();

      this.wroteAt = Date.now();

      return result;
    } finally {
      this.writing--;
    }
  }

  /** Whether a write is under way or ended within `ms`, as the dev server keeps pages open after one. */
  wroteWithin(ms: number): boolean {
    return this.writing > 0 || Date.now() < this.wroteAt + ms;
  }

  private async git(args: string[], input?: string): Promise<string> {
    return (await this.exec(args, input)).toString();
  }

  /** The output of a `-z` command. */
  private async records(args: string[]): Promise<string[]> {
    return (await this.git(args)).split("\0").filter(Boolean);
  }

  /** The tree of the managed files as they are now, shared by callers asking before it is taken. */
  snapshot(): Promise<string> {
    return (this.queued ??= this.exclusively(async () => {
      // Yields, so `queued` is assigned before it is cleared.
      await Promise.resolve();
      this.queued = undefined;

      const listed = await this.records([
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        ...this.managed.paths,
      ]);
      const files = listed.filter((path) => this.managed.includes(path));

      await this.git(
        ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
        nulTerminated(files),
      );

      return (await this.git(["write-tree"])).trim();
    }));
  }

  /** The tree of the draft, built as it is found where every save builds, hand edits included. */
  async draftTree(): Promise<string> {
    const tree = await this.snapshot();

    if (this.builds === "every-save" && tree !== this.published) this.build(tree);

    return tree;
  }

  /** Starts a build of `tree`, unless the last one was of it. */
  build(tree: string): void {
    if (this.built?.tree !== tree) this.built = { tree, since: Date.now() };
  }

  /** A build started anew is another revision, as the commit a Git backend makes for it is. */
  revisionOf(tree: string): string {
    return `${tree}.${this.built?.since ?? 0}`;
  }

  record(message: string): void {
    this.messages.push(message);
  }

  async publish(tree: string): Promise<void> {
    await this.assign(tree);
    this.reset();
    this.publishedAt = Date.now();
  }

  /** Puts `only` or all changed files back as they are published, removing those which are not. */
  async discard(changes: readonly FileChange[], only?: FileChange): Promise<void> {
    const paths = (only ? [only] : changes).flatMap(changedPaths);

    await this.exclusively(() =>
      this.git(["restore", `--source=${this.published}`, "--staged", "--worktree", "--", ...paths]),
    );

    // What remains of the draft keeps its history.
    if (!only || changes.length === 1) this.reset();
  }

  /** Forgets the draft, as deleting its branch does. */
  private reset(): void {
    this.messages = [];
    this.built = undefined;
  }

  private async assign(tree: string): Promise<void> {
    const lines = await this.records([
      "ls-tree",
      "-r",
      "-z",
      "--format=%(objectname) %(path)",
      tree,
      "--",
      ...this.managed.paths,
    ]);

    this.published = tree;
    this.files = new Map(
      lines.map((line) => {
        const space = line.indexOf(" ");

        return [line.slice(space + 1), line.slice(0, space)];
      }),
    );
  }

  /** What `tree` changes of the published files. */
  async compare(tree: string): Promise<FileChange[]> {
    const output = await this.records([
      "diff-tree",
      "-r",
      "-z",
      "--find-renames",
      "--no-abbrev",
      "--relative",
      this.published,
      tree,
    ]);
    const fields = output.values();
    const changes: FileChange[] = [];

    for (const record of fields) {
      const [, , , after, status = ""] = record.split(" ");
      const kind = KINDS[status.charAt(0)] ?? "modified";
      const source = fields.next().value ?? "";
      const path = kind === "renamed" ? (fields.next().value ?? "") : source;

      changes.push({
        path,
        kind,
        ...(kind === "renamed" && { previousPath: source }),
        ...(kind !== "deleted" && { version: after }),
      });
    }

    return changes;
  }

  publishedVersion(path: string): string | undefined {
    return this.files.get(path);
  }

  /** The published files at or below `path`, with the blob of each. */
  publishedFiles(path: string): { path: string; version: string }[] {
    return this.files
      .entries()
      .filter(([file]) => isWithinDir(file, path))
      .map(([file, version]) => ({ path: file, version }))
      .toArray();
  }

  /** A blob as a checkout writes it, so a Git LFS pointer answers with its file. */
  blob(id: string, path: string): Promise<Buffer> {
    return this.exec(["cat-file", "--filters", `--path=${path}`, id]);
  }

  blobUrl(id: string, path: string): string {
    return `${this.blobRoute}?${new URLSearchParams({ id, path })}`;
  }
}

interface ManagedPaths {
  paths: string[];
  includes: (path: string) => boolean;
}

/** Git scans literal roots. Only files the CMS actually manages may be discarded. */
function managedPaths({ media, collections }: ManagedContent): ManagedPaths {
  // The object store's dev copy is live like the store, so it stays out of the changeset.
  const { directory, extensions } = media.repo;
  const paths = new Set([directory]);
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
    includes: (path) => {
      const file = stripMediaPrefix(path, directory);

      return (
        entries.some((col) =>
          col.loaderFileName ? path === col.loaderFileName : globEntry(col, path) !== null,
        ) ||
        (file !== null && libraryPathIssue(file, extensions) === null)
      );
    },
  };
}
