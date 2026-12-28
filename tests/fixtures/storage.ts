import {
  StorageBase,
  type CommitOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import type { Draft, VersionedContent } from "@/server/storage/types";
import { ApiError } from "@/server/errors";
import type { CollectionManifest, Deployment, MediaFile } from "@/shared/types";
import { repoMedia } from "@tests/fixtures/media";

/** The rest of the storage contract, for a test that only cares about its collections. */
const media = repoMedia([".png"]);

export const storageOptions = (collections: CollectionManifest): StorageOptions => ({
  collections,
  media,
  loadCollections: async () => ({
    collections: Object.fromEntries(Object.keys(collections).map((name) => [name, {}])),
  }),
  components: {},
  login: "alice",
});

/**
 * A `StorageBase` with every abstract member answered, so a test only writes the
 * ones it exercises.
 *
 * Here rather than in each test file because the list is the storage contract:
 * when it grows, it grows in one place instead of breaking every test that
 * happened to subclass the real thing.
 */
export class StubStorage extends StorageBase {
  protected globPaths(): Promise<Iterable<TreeFile>> {
    return Promise.resolve([]);
  }
  listMedia(): Promise<MediaFile[]> {
    return Promise.resolve([]);
  }
  liveRevisions(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }
  writeMedia() {
    return Promise.resolve();
  }
  protected commitFiles(_writes: readonly FileWrite[], _message: string): Promise<void> {
    return Promise.resolve();
  }
  protected fetchFileContent(_path: string): Promise<VersionedContent> {
    return Promise.reject(new Error("n/a"));
  }
  protected readRepoMedia(): Promise<never> {
    return Promise.reject(new Error("n/a"));
  }
  protected commitFile(
    _path: string,
    _content: string,
    _message: string,
    _options?: CommitOptions,
  ): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }
  protected removeFile(_path: string, _message: string, _expectedVersion?: string): Promise<void> {
    return Promise.resolve();
  }
  publish() {
    return Promise.resolve();
  }
  update() {
    return Promise.resolve();
  }
  discard() {
    return Promise.resolve();
  }
  getDeployment(): Promise<Deployment | null> {
    return Promise.resolve(null);
  }
  buildBranch() {
    return Promise.resolve();
  }
  getChangeDetail() {
    return Promise.resolve({});
  }
  getChanges(): Promise<Draft> {
    return Promise.resolve({ changes: [], digest: "", behind: false });
  }
}

/** A backend whose repository holds empty files at the paths in `tree`, recording the files it writes. */
export class TreeStorage extends StubStorage {
  tree: string[] = [];
  written: string[] = [];

  protected override globPaths(): Promise<TreeFile[]> {
    return Promise.resolve(this.tree.map((path) => ({ path })));
  }

  protected override fetchFileContent(path: string): Promise<VersionedContent> {
    return this.tree.includes(path)
      ? Promise.resolve({ content: "" })
      : Promise.reject(new ApiError(404, `Not found: ${path}`));
  }

  protected override commitFile(path: string): Promise<undefined> {
    this.written.push(path);

    return Promise.resolve(undefined);
  }
}
