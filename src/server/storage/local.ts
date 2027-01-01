/**
 * The working tree as a storage backend and a directory as the object store, used by `astro dev`.
 * A {@link DevBranch} stands in for the remote repository, so publishing, review and builds work as they do there.
 * Node-only, the integration substitutes a stub in any build that is not a dev run.
 */
import { hash } from "node:crypto";
import { constants, openAsBlob, type Stats } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "pathe";
import {
  globRoots,
  type CollectionManifestEntry,
  type ChangeDetail,
  type Deployment,
  type DeploymentTarget,
  type MediaFile,
} from "@/shared/types";
import {
  StorageBase,
  changeAt,
  changeDetail,
  changedAfterReview,
  decodeText,
  reviewFile,
  type CommitOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import type { Draft, MediaContent, MediaUpload, VersionedContent } from "@/server/storage/types";
import { StaleWriteError, found, isErrnoCode, isNotFound } from "@/server/storage/types";
import type { DevBranch } from "@/server/storage/dev-branch";
import { markPreReviewed, touchedByWrites, type Touched } from "@/server/storage/authorship";
import { assertWithinBase, isWithin } from "@/server/storage/paths";
import { claim, listFiles, writeAtomic } from "@/server/storage/files";
import { partialContent, type ByteRange } from "@/shared/http";
import { changesetDigest } from "@/server/digest";
import { assertSize, occupied } from "@/server/library-path";
import { ObjectStoreLibrary } from "@/server/media";
import { HttpError } from "@/server/errors";
import { draftBranch } from "@/shared/repo";
import { PUBLISHED } from "@/shared/references";
import type { ClientS3Library } from "@/shared/media";
import type { MediaStore } from "@/media/s3-store";

/** How long a simulated build takes. */
const BUILD_MS = 10_000;

const buildState = (since: number): Deployment["state"] =>
  Date.now() - since < BUILD_MS ? "pending" : "success";

export class LocalStorage extends StorageBase {
  private readonly branch: DevBranch;
  /** The roots as the filesystem names them, resolved once. */
  private canonicalRoots?: Promise<{
    root: string;
    managed: Map<string, string>;
  }>;

  constructor(branch: DevBranch, options: StorageOptions) {
    super(options);
    this.branch = branch;
  }

  protected override invalidating<T>(write: () => Promise<T>): Promise<T> {
    return this.branch.write(async () => {
      // Again in the queue, as a write ahead of this one may have added a reference.
      if (this.scanned !== undefined) await this.buildOn(this.scanned);

      return super.invalidating(write);
    });
  }

  private roots(): Promise<{ root: string; managed: Map<string, string> }> {
    this.canonicalRoots ??= (async () => {
      const { rootDir } = this.branch;
      const [root, managed] = await Promise.all([
        canonical(rootDir),
        Promise.all(
          this.branch.managed.paths.map(async (dir): Promise<[string, string]> => {
            const absolute = join(rootDir, dir);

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
    const { rootDir } = this.branch;
    const fullPath = join(rootDir, path);

    assertWithinBase(fullPath, rootDir);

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

    return (await statFiles(resolved)).map(([name, stats]) => mediaFile(join(path, name), stats));
  }

  private async writeFileAt(
    path: string,
    content: string | Uint8Array | ReadableStream<Uint8Array>,
    createOnly = false,
  ): Promise<void> {
    await writeWhole(await this.resolve(path), path, content, createOnly);
  }

  override revision(): Promise<string> {
    return this.options.published ? Promise.resolve(this.branch.published) : this.branch.snapshot();
  }

  async liveRevisions(): Promise<Record<string, string>> {
    return { [PUBLISHED]: this.branch.published };
  }

  protected async globPaths(col: CollectionManifestEntry): Promise<TreeFile[]> {
    const files = await Promise.all(
      globRoots(col).map(async ({ path, file }) =>
        this.options.published ? this.branch.publishedFiles(path) : this.filesAt(path, file),
      ),
    );

    return files.flat();
  }

  protected override async fetchFileContent(path: string): Promise<VersionedContent> {
    const content = decodeText(await this.fileBytes(path), path);

    return { content, version: hash("sha256", content) };
  }

  private async fileBytes(path: string): Promise<Uint8Array> {
    if (!this.options.published) return readFile(await this.resolve(path));

    const version = this.branch.publishedVersion(path);

    if (version === undefined) throw new HttpError(`Not published: ${path}`, "notFound");

    return this.branch.blob(version, path);
  }

  /** Records a write as the commit a Git backend makes of it, which an on-demand build has yet to be asked for. */
  private record(message: string, touched: Touched[]): void {
    this.branch.record(this.draftMessage(message, touched));
  }

  /** The working tree has no file state to name, so a version is the contents' hash. */
  protected async commitFile(
    path: string,
    content: string,
    message: string,
    { precondition, copyOf }: CommitOptions = {},
  ): Promise<string> {
    const absent = precondition !== undefined && "absent" in precondition;

    if (precondition !== undefined && !absent) await this.assertVersion(path, precondition.version);

    // The claim refuses an occupied path in one step, so nothing can take it in between.
    await this.writeFileAt(path, content, absent);
    this.record(message, [{ path, from: copyOf }]);

    return hash("sha256", content);
  }

  protected async removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void> {
    if (expectedVersion !== undefined) await this.assertVersion(path, expectedVersion);

    await rm(await this.resolve(path), { force: true });
    this.record(message, [{ path }]);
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
    this.record(`upload ${repoPath}`, [{ path: repoPath }]);
  }

  /** One write after another, with every version and move destination checked first. */
  protected async commitFiles(writes: readonly FileWrite[], message: string): Promise<void> {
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

    this.record(message, touchedByWrites(writes));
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
    }
  }

  protected async readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent> {
    return fileContent(await this.resolve(repoPath), range);
  }

  /** The working tree against what is published, as a Git backend compares its draft branch. */
  private async draft() {
    const tree = await this.branch.draftTree();
    const changes = markPreReviewed(await this.branch.compare(tree), this.branch.messages);

    return {
      tree,
      changes,
      digest: changesetDigest(changes, this.branch.published),
      revision: this.branch.revisionOf(tree),
    };
  }

  private async reviewedDraft(digest: string) {
    const draft = await this.draft();

    if (!draft.changes.length || digest !== draft.digest) throw changedAfterReview();

    return draft;
  }

  publish(digest: string): Promise<void> {
    return this.invalidating(async () => {
      const { tree } = await this.reviewedDraft(digest);

      await this.branch.publish(tree);
    });
  }

  // Only publishing moves what is published, so the draft is never behind it.
  async update(): Promise<void> {}

  discard(digest: string, path?: string): Promise<void> {
    return this.invalidating(async () => {
      const { changes } = await this.reviewedDraft(digest);
      const only = path === undefined ? undefined : changeAt(changes, path);

      await this.branch.discard(changes, only);
    });
  }

  async getDeployment(target: DeploymentTarget): Promise<Deployment | null> {
    if (target === "production") {
      return { state: buildState(this.branch.publishedAt), revision: this.branch.published };
    }

    const tree = await this.branch.draftTree();
    const { built, published } = this.branch;

    if (tree === published) return null;

    const revision = this.branch.revisionOf(tree);
    const state = built && buildState(built.since);

    return state && built.tree === tree
      ? { state, revision }
      : { state: "idle", revision, earlier: state };
  }

  // A simulated build never fails, so there is nothing to retry.
  async buildBranch(): Promise<void> {
    this.branch.build(await this.branch.snapshot());
  }

  async getChanges(): Promise<Draft> {
    const { changes, digest, revision } = await this.draft();

    if (!changes.length) return { changes, digest: "", behind: false };

    return {
      changes,
      digest,
      revision,
      branch: draftBranch(this.options.login),
      behind: false,
    };
  }

  async getChangeDetail(path: string, digest: string): Promise<ChangeDetail> {
    const { changes } = await this.reviewedDraft(digest);
    const version = async (id: string, at: string) =>
      reviewFile(await this.branch.blob(id, at), this.branch.blobUrl(id, at));

    return changeDetail(
      changes,
      path,
      (source) => version(this.branch.publishedVersion(source)!, source),
      (change) => version(change.version!, path),
    );
  }
}

/** The object store's stand-in, a directory whose files are its keys. */
class DirectoryStore implements MediaStore {
  private readonly branch: DevBranch;
  private readonly directory: string;

  constructor(branch: DevBranch, directory: string) {
    this.branch = branch;
    this.directory = directory;
  }

  private at(key: string): string {
    return join(this.directory, key);
  }

  async list(prefix: string) {
    return (await statFiles(this.directory)).flatMap(([key, { size, mtimeMs: modified }]) =>
      key.startsWith(prefix) ? [{ key, size, modified }] : [],
    );
  }

  async head(key: string) {
    const stats = await found(stat(this.at(key)));

    return stats?.isFile() ? { modified: stats.mtimeMs } : undefined;
  }

  // A directory takes its uploads through the server.
  presignUpload(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    return (await openAsBlob(this.at(key))).stream();
  }

  // Never over an existing file, as the store's copy. The copy is written now, as a store dates it.
  copy(from: string, to: string): Promise<void> {
    return this.branch.tracked(async () => {
      await mkdir(dirname(this.at(to)), { recursive: true });
      await copyFile(this.at(from), this.at(to), constants.COPYFILE_EXCL);
    });
  }

  remove(key: string): Promise<void> {
    return this.branch.tracked(() => rm(this.at(key), { force: true }));
  }
}

/** The object store's library on a {@link DirectoryStore}, which only reads and uploads go around. */
export class LocalObjectStore extends ObjectStoreLibrary {
  private readonly branch: DevBranch;
  private readonly directory: string;

  constructor(branch: DevBranch, directory: string, library: ClientS3Library) {
    const store = new DirectoryStore(branch, directory);

    super(store, { publicUrl: library.publicUrl, prefix: "" }, library);
    this.branch = branch;
    this.directory = directory;
  }

  override async readMedia(path: string, range?: ByteRange): Promise<MediaContent> {
    return fileContent(join(this.directory, this.toKey(path)), range);
  }

  /** A key is written once, as the store's. */
  async uploadMedia(path: string, { body, size }: MediaUpload): Promise<void> {
    assertSize(size, this.library);
    await this.branch.tracked(() =>
      writeWhole(join(this.directory, this.toKey(path)), path, body, true),
    );
  }
}

/** Writes a file whole, an `exclusive` write refusing an existing one as `name` being occupied. */
async function writeWhole(
  target: string,
  name: string,
  content: Parameters<typeof writeAtomic>[1],
  exclusive: boolean,
): Promise<void> {
  try {
    await writeAtomic(target, content, { exclusive });
  } catch (error) {
    if (exclusive && isErrnoCode(error, "EEXIST")) throw occupied(name);

    throw error;
  }
}

/** Every file below `directory` with its metadata, none where there is no such directory. */
async function statFiles(directory: string): Promise<[string, Stats][]> {
  const names = (await found(listFiles(directory))) ?? [];
  const files = await Promise.all(
    names.map(async (name): Promise<[string, Stats][]> => {
      // Gone since it was listed, such as what a write in progress puts aside.
      const stats = await found(stat(join(directory, name)));

      return stats ? [[name, stats]] : [];
    }),
  );

  return files.flat();
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([stat(a), stat(b)]);

  return first.ino === second.ino && first.dev === second.dev;
}

/** Streamed from disk, and only the range asked for, so no read costs the whole file. */
async function fileContent(path: string, range?: ByteRange): Promise<MediaContent> {
  const stats = await stat(path);
  const partial = range && partialContent(range, stats.size);
  const base = { version: statVersion(stats), partial };

  if (partial && !partial.span) return { ...base, body: null };

  // A file-backed blob reads nothing until it is sent.
  const blob = await openAsBlob(path);

  return {
    ...base,
    body: partial?.span ? blob.slice(partial.span.start, partial.span.end + 1) : blob,
  };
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
