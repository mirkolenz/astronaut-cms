/**
 * The working tree as a storage backend, used by `astro dev`.
 * Node-only, the integration substitutes a stub in any build that is not a dev run.
 */
import { openAsBlob, type Stats } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "pathe";
import {
  globRoots,
  type CollectionManifestEntry,
  type ChangeDetail,
  type Deployment,
  type MediaFile,
} from "@/shared/types";
import {
  StorageBase,
  decodeText,
  type CommitOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import type {
  Draft,
  MediaContent,
  MediaUpload,
  UploadIntent,
  UploadTicket,
  VersionedContent,
} from "@/server/storage/types";
import { StaleWriteError, found, isErrnoCode, isNotFound } from "@/server/storage/types";
import {
  discardChanges,
  managedPaths,
  readChangeDetail,
  readChanges,
  type ManagedPaths,
} from "@/server/storage/git-changes";
import { assertWithinBase, isWithin } from "@/server/storage/paths";
import { claim, claimContent, listFiles, writeAtomic } from "@/server/storage/files";
import { partialContent, type ByteRange } from "@/shared/http";
import { changesetDigest, sha256 } from "@/shared/digest";
import { occupied } from "@/server/library-path";

interface LocalConfig {
  /** Absolute project root. */
  rootDir: string;
}

export class LocalStorage extends StorageBase {
  private readonly rootDir: string;
  private readonly managed: ManagedPaths;
  /** The roots as the filesystem names them, resolved once. */
  private canonicalRoots?: Promise<{
    root: string;
    managed: Map<string, string>;
  }>;

  constructor(config: LocalConfig, options: StorageOptions) {
    super(options);
    this.rootDir = config.rootDir;
    this.managed = managedPaths(options);
  }

  private roots(): Promise<{ root: string; managed: Map<string, string> }> {
    this.canonicalRoots ??= (async () => {
      const [root, managed] = await Promise.all([
        canonical(this.rootDir),
        Promise.all(
          this.managed.paths.map(async (dir): Promise<[string, string]> => {
            const absolute = join(this.rootDir, dir);

            return [absolute, await canonical(absolute)];
          }),
        ),
      ]);

      return { root, managed: new Map(managed) };
    })();

    return this.canonicalRoots;
  }

  /** A project-relative path as an absolute one the CMS may touch, bounded to the managed directories. */
  protected async resolve(path: string): Promise<string> {
    const fullPath = join(this.rootDir, path);

    assertWithinBase(fullPath, this.rootDir);

    const { root, managed } = await this.roots();
    const actualManagedRoot = managed
      .entries()
      .find(([absolute]) => isWithin(fullPath, absolute))?.[1];

    if (actualManagedRoot === undefined) {
      throw new Error(`Path is not managed by the CMS: ${path}`);
    }

    if (
      !isWithin(actualManagedRoot, root) ||
      !isWithin(await canonical(fullPath), actualManagedRoot)
    ) {
      throw new Error(`Path escapes the managed directory: ${path}`);
    }

    return fullPath;
  }

  /** Every file below a managed directory, or the managed file itself, project-relative. */
  private async filesAt(path: string, file = false): Promise<MediaFile[]> {
    const resolved = await this.resolve(path);

    if (file) {
      const stats = await found(stat(resolved));

      return stats?.isFile() ? [mediaFile(path, stats)] : [];
    }

    const names = (await found(listFiles(resolved))) ?? [];

    return Promise.all(
      names.map(async (name) => mediaFile(join(path, name), await stat(join(resolved, name)))),
    );
  }

  private async writeFileAt(
    path: string,
    content: string | Uint8Array | ReadableStream<Uint8Array>,
    createOnly = false,
  ): Promise<void> {
    try {
      await writeAtomic(await this.resolve(path), content, { exclusive: createOnly });
    } catch (error) {
      if (createOnly && isErrnoCode(error, "EEXIST")) throw occupied(path);

      throw error;
    }
  }

  protected async globPaths(col: CollectionManifestEntry): Promise<TreeFile[]> {
    const files = await Promise.all(
      globRoots(col).map(({ path, file }) => this.filesAt(path, file)),
    );

    return files.flat();
  }

  protected override async fetchFileContent(path: string): Promise<VersionedContent> {
    const content = decodeText(await readFile(await this.resolve(path)), path);

    return { content, version: await sha256(content) };
  }

  /** The working tree has no file state to name, so a version is the contents' hash. */
  protected async commitFile(
    path: string,
    content: string,
    _message?: string,
    { precondition }: CommitOptions = {},
  ): Promise<string> {
    const absent = precondition !== undefined && "absent" in precondition;

    if (precondition !== undefined && !absent) await this.assertVersion(path, precondition.version);

    // The claim is one syscall that refuses an occupied path, so nothing can take it in between.
    await this.writeFileAt(path, content, absent);

    return sha256(content);
  }

  protected async removeFile(
    path: string,
    _message?: string,
    expectedVersion?: string,
  ): Promise<void> {
    if (expectedVersion !== undefined) await this.assertVersion(path, expectedVersion);

    await rm(await this.resolve(path), { force: true });
  }

  private async assertVersion(path: string, expectedVersion: string): Promise<void> {
    const current = await found(this.fetchFileContent(path));

    if (current?.version !== expectedVersion) throw new StaleWriteError(path);
  }

  async listMedia(): Promise<MediaFile[]> {
    return this.mediaFiles(await this.filesAt(this.mediaDirectory));
  }

  protected async writeMedia(
    repoPath: string,
    { body }: MediaUpload,
    overwrite: boolean,
  ): Promise<void> {
    await this.writeFileAt(repoPath, body, !overwrite);
  }

  /** One write after another, with every version and move destination checked first. */
  protected async commitFiles(writes: readonly FileWrite[]): Promise<void> {
    await Promise.all(
      writes.map(async ({ path, from, version }) => {
        if (version !== undefined) await this.assertVersion(from ?? path, version);

        if (from !== undefined) await this.assertFree(from, path);
      }),
    );

    for (const { path, content, from } of writes) {
      if (content !== undefined) {
        await this.writeFileAt(path, content, from !== undefined);
      }

      if (from === undefined) continue;

      if (content === undefined) await this.moveFile(from, path);
      else await rm(await this.resolve(from));
    }
  }

  /** Refuses a move onto a file, unless it is the source itself, which a case-only rename finds. */
  private async assertFree(from: string, to: string): Promise<void> {
    const [source, target] = await Promise.all([this.resolve(from), this.resolve(to)]);

    if ((await found(stat(target))) && !(await sameFile(source, target))) throw occupied(to);
  }

  private async moveFile(from: string, to: string): Promise<void> {
    const source = await this.resolve(from);
    const target = await this.resolve(to);

    await mkdir(dirname(target), { recursive: true });

    try {
      await claim(source, target);
    } catch (error) {
      if (!isErrnoCode(error, "EEXIST")) throw error;

      // A case-only rename on a case-insensitive filesystem finds the source itself there.
      if (!(await sameFile(source, target))) throw occupied(to);

      await rename(source, target);

      return;
    }

    await rm(source);
  }

  /** Streamed from disk, and only the range asked for, so no read costs the whole file. */
  protected async readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent> {
    const fullPath = await this.resolve(repoPath);
    const stats = await stat(fullPath);
    const partial = range && partialContent(range, stats.size);
    const base = { version: statVersion(stats), partial };

    if (partial && !partial.span) return { ...base, body: null };

    // A file-backed blob reads nothing until it is sent.
    const blob = await openAsBlob(fullPath);

    return {
      ...base,
      body: partial?.span ? blob.slice(partial.span.start, partial.span.end + 1) : blob,
    };
  }

  // The working tree is the published state, so only discard does anything.
  async publish(): Promise<void> {}
  async update(): Promise<void> {}

  async discard(digest: string): Promise<void> {
    await discardChanges(this.rootDir, this.managed, digest);
    this.invalidate();
  }

  async getDeployment(): Promise<Deployment | null> {
    return null;
  }

  async buildBranch(): Promise<void> {}

  async getChanges(): Promise<Draft> {
    const changes = await readChanges(this.rootDir, this.managed);

    return { changes, digest: await changesetDigest(changes), behind: false };
  }

  getChangeDetail(path: string, digest: string): Promise<ChangeDetail> {
    return readChangeDetail(this.rootDir, this.managed, path, digest);
  }
}

/** The object store's dev stand-in, a directory whose keys are written once like the store's. */
export class LocalObjectStore extends LocalStorage {
  protected override assertWritableMediaPath(_path: string): void {}

  /** The stand-in's ticket, which sends the bytes through this server, where the write claims the key. */
  async beginUpload(path: string, { size }: UploadIntent): Promise<UploadTicket> {
    this.assertUploadable(path, size);

    return { direct: false };
  }

  /** Copies as the store does, keeping the original for whatever still uses it. */
  override async renameMedia(from: string, to: string): Promise<void> {
    const [source, target] = await Promise.all([
      this.resolve(this.mediaRepoPath(from)),
      this.resolve(this.mediaRepoPath(to)),
    ]);

    await mkdir(dirname(target), { recursive: true });
    await this.invalidating(() => claimContent(source, target));
  }
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([stat(a), stat(b)]);

  return first.ino === second.ino && first.dev === second.dev;
}

/** Resolves every existing segment and preserves the missing tail of a new path. */
async function canonical(path: string): Promise<string> {
  const tail: string[] = [];
  let existing = path;

  for (;;) {
    try {
      return join(await realpath(existing), ...tail);
    } catch (err) {
      if (!isNotFound(err)) throw err;

      const parent = dirname(existing);

      if (parent === existing) throw err;

      tail.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** A version read off the metadata, so no listing has to hash the bytes. */
const statVersion = ({ size, mtimeMs }: Stats): string => `${size}-${mtimeMs}`;

const mediaFile = (path: string, stats: Stats): MediaFile => ({
  path,
  size: stats.size,
  version: statVersion(stats),
});
