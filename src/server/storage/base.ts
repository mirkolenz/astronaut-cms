import { join } from "pathe";
import { TomlDate } from "smol-toml";
import type {
  BranchStatus,
  ChangeRequestSummary,
  MediaBackend,
  MediaContent,
  MediaUpload,
  BuildMode,
  PublishMode,
  StorageBackend,
  UploadTicket,
} from "@/server/storage/types";
import {
  found,
  isNotFound,
  mapMergeError,
  staleWrite,
  StaleWriteError,
  versioned,
  type Precondition,
  type VersionedContent,
} from "@/server/storage/types";
import type {
  CollectionManifest,
  CollectionManifestEntry,
  EntryMeta,
  EntryContent,
  EntryFormat,
  SaveEntryRequest,
  MediaFile,
  FileCollectionInfo,
  FileChange,
  CommitCheck,
  Deployment,
  DeploymentTarget,
  TrashedFile,
} from "@/shared/types";
import { asEntryFormat, entryFilePath, globEntry } from "@/shared/types";
import {
  parseContent,
  parseMultiEntryFile,
  serializeContent,
  serializeMultiEntryFile,
  type FileEntries,
  type MultiEntryFile,
} from "@/shared/content-parser";
import {
  assertEntryDeletable,
  assertEntryWritable,
  type ContentSource,
  type MediaSource,
} from "@/server/validation";
import {
  assertWithinSizeLimit,
  isLibraryFile,
  type ClientMediaConfig,
  type MediaLibraryId,
  type WorkingTreeLibrary,
} from "@/shared/media";
import { isRecord, type ComponentSchemaMap, type FieldSchema } from "@/shared/field-schema";
import { activeVariant } from "@/shared/field-to-zod";
import { getFileExtension, stripMediaPrefix } from "@/shared/paths";
import { HttpError, checked } from "@/server/errors";
import { ContentValidationError, diagnostic } from "@/shared/diagnostics";
import { assertLibraryPath } from "@/server/library-path";
import {
  configuredRemote,
  formatPointer,
  LfsClient,
  lfsMatcher,
  parseLfsConfig,
  parsePointer,
  type LfsRemote,
} from "@/server/lfs";

const untrashable =
  "This library keeps its deletions in the changeset rather than a trash. Discard the pending changes to bring a deleted file back.";

const BRANCH_PREFIX = "cms/";

// The marker leads the message, since Cloudflare Pages only reads it as a prefix.
// GitHub Actions, GitLab CI, Netlify and Cloudflare Workers Builds read it anywhere.
const SKIP_BUILD = "[skip ci]";

/** The message of the empty commit that starts a build of the draft branch. */
const BUILD_MESSAGE = "Build preview";

/** A host reports a new head within seconds, so one unreported for longer has none building it. */
const UNREPORTED_WINDOW = 5 * 60_000;

/** The head of a branch, and how to commit nothing on top of it. */
export interface BranchHead {
  sha: string;
  message: string;
  /** When the head was committed, in milliseconds since the epoch. */
  date: number;
  /** Commits nothing on top of the head, so the host builds what the branch holds. */
  commitEmpty(message: string): Promise<void>;
}

const occupied = (path: string): HttpError =>
  new HttpError(`A file already exists at "${path}".`, 409);

/** The schema of the value at `key` inside a container that `field` describes. */
function childSchema(
  field: FieldSchema | undefined,
  key: string | number,
): FieldSchema | undefined {
  switch (field?.type) {
    case "array":
      return typeof key === "number" ? field.element : undefined;
    case "tuple":
      return typeof key === "number" ? field.items[key] : undefined;
    case "object":
      return typeof key === "string" ? field.shape[key] : undefined;
    case "record":
      return typeof key === "string" ? field.value : undefined;
    default:
      return undefined;
  }
}

/** Restore TOML date types lost when entry data passed through the JSON API. */
function restoreTomlDates<T>(
  value: T,
  previous: unknown,
  schema: FieldSchema | null | undefined,
  path = "",
): T {
  const field = schema?.type === "union" ? activeVariant(schema, value) : (schema ?? undefined);
  const restore = (item: unknown, old: unknown, key: string | number): unknown =>
    restoreTomlDates(item, old, childSchema(field, key), path ? `${path}.${key}` : `${key}`);

  if (typeof value === "string" && (previous instanceof Date || field?.type === "date")) {
    const date = new TomlDate(value);

    if (date.isValid()) return date as T;

    const parsed = new Date(value);

    if (!Number.isNaN(parsed.getTime())) return new TomlDate(parsed.toISOString()) as T;

    if (field?.type !== "date") return value;

    throw new ContentValidationError([diagnostic("Expected a TOML date.", path)]);
  }

  if (Array.isArray(value)) {
    const old = Array.isArray(previous) ? previous : [];

    return value.map((item, index) => restore(item, old[index], index)) as T;
  }

  if (isRecord(value)) {
    const old = isRecord(previous) ? previous : {};

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, restore(item, old[key], key)]),
    ) as T;
  }

  return value;
}

/** Both providers hand file contents back this way, whitespace and all. */
export const fromBase64 = (content: string): string =>
  new TextDecoder().decode(Uint8Array.fromBase64(content));

/**
 * What `load` answers for `key`, loaded at most once into `cache` and shared by
 * every caller. A failure is dropped rather than kept, so the next caller
 * retries instead of reading it.
 */
export function memoized<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  load: () => Promise<V>,
): Promise<V> {
  const cached = cache.get(key);

  if (cached) return cached;

  const pending = load().catch((error: unknown): never => {
    if (cache.get(key) === pending) cache.delete(key);

    throw error;
  });

  cache.set(key, pending);

  return pending;
}

/** A file collection's container, parsed. */
interface FileCollection extends MultiEntryFile {
  path: string;
  format: EntryFormat;
  /** The container's version, which is every one of its entries' version too. */
  version?: string;
}

/** Everything a backend needs that is not the provider credential itself. */
export interface StorageOptions {
  collections: CollectionManifest;
  /** Both libraries, which decide how an entry spells an asset. */
  media: ClientMediaConfig;
  /**
   * The library this instance serves: the repository library, or, in a dev
   * run, the working-tree stand-in for the object store.
   */
  library: WorkingTreeLibrary;
  components: ComponentSchemaMap;
  /** The signed-in editor, which is what the draft branch is named after. */
  login: string;
}

/** How a Git backend's draft branch is published and built. */
export interface BranchOptions {
  publishMode: PublishMode;
  builds: BuildMode;
  /** Start of the name of the checks that report a deployment, every check without it. */
  deploymentStatus?: string;
}

/** Whether hosts and CI skip the commit, see {@link BranchedStorage.draftMessage}. */
const isMarked = (head: Pick<BranchHead, "message">): boolean =>
  head.message.startsWith(SKIP_BUILD);

/**
 * The checks reporting a head's deployment reduced to one state: failed when
 * any failed, building while any runs. Without a report, a head that is only
 * built on request waits for an editor, and any other is queued until the
 * window for its first report has passed.
 */
export function deploymentOf(
  head: { onRequest: boolean; date: number },
  checks: readonly CommitCheck[],
  status?: string,
  now = Date.now(),
): Deployment {
  const relevant = status ? checks.filter((check) => check.name.startsWith(status)) : checks;
  const failed = relevant.find((check) => check.state === "failure");

  if (failed) return { state: "failure", url: failed.url };

  if (relevant.some((check) => check.state === "pending")) return { state: "pending" };

  if (relevant.length) return { state: "success" };

  if (head.onRequest) return { state: "idle" };

  return { state: now - head.date < UNREPORTED_WINDOW ? "queued" : "unknown" };
}

/**
 * A Git storage backend is also the repository media library: media there is
 * committed to the same draft branch as content. Entry validation checks assets
 * against whichever library a reference names, which {@link useMediaLibraries}
 * hands it.
 *
 * One instance serves one request. Nothing here is cached across requests, which
 * is what makes it correct on a serverless runtime where an instance may be
 * shared between editors or discarded between clicks.
 */
export abstract class StorageBase implements StorageBackend, MediaBackend {
  protected readonly options: StorageOptions;
  protected readonly schemas: CollectionManifest;
  protected readonly mediaDirectory: string;
  private libraryOf: (library: MediaLibraryId) => MediaSource = () => this;

  /**
   * The container file of each file collection, read at most once per request.
   * Every entry of one lives in the same file, so a reference scan over an
   * N-entry collection would otherwise fetch and re-parse it N times.
   */
  private readonly containers = new Map<string, Promise<FileCollection>>();
  /**
   * Each collection's listing, made at most once between writes. Every entry
   * read and write looks its entry up in it, so a rename would otherwise list
   * the collection three times.
   */
  private readonly listings = new Map<string, Promise<EntryMeta[]>>();

  constructor(options: StorageOptions) {
    this.options = options;
    this.schemas = options.collections;
    this.mediaDirectory = options.library.directory;
  }

  /** Only the listings are needed, so this never grants writes to a library it does not own. */
  useMediaLibraries(libraryOf: (library: MediaLibraryId) => MediaSource): void {
    this.libraryOf = libraryOf;
  }

  listEntries(collection: string): Promise<EntryMeta[]> {
    return memoized(this.listings, collection, async () => {
      const col = this.schemas[collection];

      if (!col) return [];

      if (this.isFileCollection(collection)) return this.listFileCollectionEntries(collection);

      return Iterator.from(await this.globPaths(col))
        .map((path) => globEntry(col, path))
        .filter((entry) => entry !== null)
        .map((entry) => ({ ...entry, collection }))
        .toArray();
    });
  }

  /**
   * Repository paths at or below a glob collection's `globRoots`, of which the
   * listing keeps the files its loader loads.
   */
  protected abstract globPaths(col: CollectionManifestEntry): Promise<Iterable<string>>;
  abstract listMedia(): Promise<MediaFile[]>;
  /**
   * All three take repository paths, lowered by the funnels below, and persist a
   * write the library's limits have already been checked against.
   */
  protected abstract writeMedia(
    repoPath: string,
    upload: MediaUpload,
    overwrite: boolean,
  ): Promise<void>;
  protected abstract moveMedia(from: string, to: string): Promise<void>;
  protected abstract removeMedia(repoPath: string): Promise<void>;
  /** A content write, after which what this request read is stale. */
  private async persist(
    path: string,
    content: string,
    message: string,
    precondition?: Precondition,
  ): Promise<string | undefined> {
    try {
      return await this.commitFile(path, content, message, precondition);
    } finally {
      this.invalidate();
    }
  }

  /** Drops the listings and containers this request read, which a write has made stale. */
  protected invalidate(): void {
    this.containers.clear();
    this.listings.clear();
  }

  /**
   * The two file primitives every content write comes down to. Which file and
   * what goes in it is decided here, uniformly, so a backend only has to know
   * how to persist one.
   *
   * The `precondition` is what the write requires of the path at the instant it
   * is claimed. A backend that can make the provider enforce it does; one that
   * cannot ignores it, and the write takes the last word as it always did.
   */
  protected abstract commitFile(
    path: string,
    content: string,
    message: string,
    precondition?: Precondition,
  ): Promise<string | undefined>;
  protected abstract removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void>;

  abstract publish(): Promise<void>;
  abstract update(): Promise<void>;
  abstract discard(): Promise<void>;
  abstract getStatus(): Promise<BranchStatus>;
  abstract getDeployment(target: DeploymentTarget): Promise<Deployment | null>;
  abstract buildBranch(): Promise<void>;
  abstract getChanges(): Promise<FileChange[]>;

  /**
   * The single funnel for content writes, and therefore where content validity is
   * enforced: an entry that does not satisfy its collection's schema (or points
   * at an asset or reference that does not exist) breaks the site's content sync,
   * so it never reaches storage. Every other write composes this one.
   */
  async saveEntry(
    collection: string,
    id: string,
    data: SaveEntryRequest,
  ): Promise<string | undefined> {
    const col = this.schema(collection);
    // An existing entry keeps its file, whose name astro may have slugged into
    // the id, so a new one also has to be absent from the listing.
    const stored = this.isFileCollection(collection)
      ? undefined
      : await this.storedEntry(collection, id);
    const path =
      !data.createOnly && stored?.format === data.format
        ? stored.path
        : entryFilePath(col, id, data.format);

    await assertEntryWritable(this.contentSource, { col, id, path, ...data });

    if (data.createOnly && stored && stored.path !== path) throw staleWrite(`${collection}/${id}`);

    const edited = this.isFileCollection(collection)
      ? await this.editFileCollection(collection, (entries, format) => {
          if (data.createOnly && entries.has(id)) throw staleWrite(`${collection}/${id}`);

          entries.set(
            id,
            format === "toml"
              ? restoreTomlDates(data.data, entries.get(id), col.schema)
              : data.data,
          );
        })
      : await this.editEntryFile(path, data, col.schema, !data.createOnly && stored?.path === path);

    // A new entry claims its path by requiring it to be absent. In a file
    // collection the path is the container, which may well exist already.
    // The entry inside it is what has to be new, and the rewrite above checked
    // that, so the claim there is on the container's version instead.
    //
    // That version is only ever adopted for a new entry: an ordinary save of a
    // file collection carries the version the editor was given or none at all,
    // and none means last-write-wins, as it does everywhere else.
    const version = data.createOnly
      ? (data.expectedVersion ?? edited.version)
      : data.expectedVersion;
    const precondition: Precondition | undefined =
      version !== undefined ? { version } : data.createOnly ? { absent: true } : undefined;

    return this.persist(edited.path, edited.content, `Update ${collection}/${id}`, precondition);
  }

  async deleteEntry(collection: string, id: string, expectedVersion?: string): Promise<void> {
    const message = `Delete ${collection}/${id}`;

    assertEntryDeletable(this.schema(collection), id);

    if (this.isFileCollection(collection)) {
      const { path, content } = await this.editFileCollection(collection, (entries) => {
        entries.delete(id);
      });

      await this.persist(path, content, message, versioned(expectedVersion));

      return;
    }

    const stored = await this.storedEntry(collection, id);

    if (!stored) throw new Error(`Entry not found: ${collection}/${id}`);

    try {
      await this.removeFile(stored.path, message, expectedVersion);
    } finally {
      this.invalidate();
    }
  }

  /**
   * Only a collection sorted by file order has an order to change, which only a
   * file collection can be: a glob collection's entries are separate files. Any
   * other order is the site's, so a rewrite would change nothing it renders.
   */
  async reorderEntries(collection: string, ids: string[], expectedVersion?: string): Promise<void> {
    if (this.schemas[collection]?.sort.by !== "file") {
      throw new Error(`Collection is not sorted by file order: ${collection}`);
    }

    const { path, content } = await this.editFileCollection(
      collection,
      (entries) =>
        new Map(
          new Set(ids)
            .union(entries)
            .values()
            .filter((id) => entries.has(id))
            .map((id) => [id, entries.get(id)!]),
        ),
    );

    await this.persist(path, content, `Reorder ${collection}`, versioned(expectedVersion));
  }

  async getEntry(collection: string, id: string): Promise<EntryContent> {
    const stored = await this.storedEntry(collection, id);

    if (!stored) throw new Error(`Entry not found: ${collection}/${id}`);

    return this.readEntry(stored);
  }

  async readEntry({ collection, id, path, format }: EntryMeta): Promise<EntryContent> {
    if (this.isFileCollection(collection)) {
      const { entries, version } = await this.readFileCollection(collection);
      const data = entries.get(id);

      if (!data) throw new Error(`Entry not found: ${collection}/${id}`);

      return { id, path, data, body: "", format, ...(version && { version }) };
    }

    const { content, version } = await this.fetchFileContent(path);
    const { data, body } = parseContent(content, format);

    return { id, path, data, body, format, ...(version && { version }) };
  }

  /** A copy under a new id, which works uniformly because saveEntry branches on layout. */
  async duplicateEntry(collection: string, sourceId: string, targetId: string): Promise<void> {
    const source = await this.getEntry(collection, sourceId);

    await this.saveEntry(collection, targetId, {
      data: source.data,
      body: source.body,
      format: source.format,
      createOnly: true,
    });
  }

  /**
   * In a glob collection two writes, a copy and the removal of the original, and
   * the version describes the removal. In a file collection both entries share
   * one container, so it is one rewrite that keeps the entry where it was, since
   * its position may be the collection's order.
   */
  async renameEntry(
    collection: string,
    oldId: string,
    newId: string,
    expectedVersion?: string,
  ): Promise<void> {
    if (oldId === newId) return;

    if (!this.isFileCollection(collection)) {
      await this.duplicateEntry(collection, oldId, newId);
      await this.deleteEntry(collection, oldId, expectedVersion);

      return;
    }

    const entry = await this.getEntry(collection, oldId);

    await assertEntryWritable(this.contentSource, {
      ...entry,
      col: this.schema(collection),
      id: newId,
    });

    const { path, content } = await this.editFileCollection(collection, (entries) => {
      if (entries.has(newId)) throw staleWrite(`${collection}/${newId}`);

      return new Map(entries.entries().map(([id, item]) => [id === oldId ? newId : id, item]));
    });

    await this.persist(
      path,
      content,
      `Rename ${collection}/${oldId} to ${newId}`,
      versioned(expectedVersion),
    );
  }

  /** The entry as the memoized listing reports it, or undefined when there is none. */
  private async storedEntry(collection: string, id: string): Promise<EntryMeta | undefined> {
    return (await this.listEntries(collection)).find((entry) => entry.id === id);
  }

  /** The raw content of a repository file, by project-relative path. */
  protected async fetchFileContent(_path: string): Promise<VersionedContent> {
    throw new Error("Not implemented");
  }

  /** What entry validation resolves references and assets against. */
  protected get contentSource(): ContentSource {
    return {
      listEntries: (collection) => this.listEntries(collection),
      existingMedia: (library, paths) => this.libraryOf(library).existingMedia(paths),
      media: this.options.media,
      components: this.options.components,
    };
  }

  // --- Repository media library ---

  /** The repository path of a library file. */
  protected mediaRepoPath(path: string): string {
    assertLibraryPath(path, this.options.library.extensions);

    return join(this.mediaDirectory, path);
  }

  /**
   * A repository library has no URL to hand out: its bytes become a commit, so
   * they have to arrive here. The checks still run now rather than on arrival,
   * so an oversized or occupied upload is refused before it is sent.
   */
  async beginUpload(
    path: string,
    size: number,
    overwrite: boolean,
  ): Promise<Extract<UploadTicket, { direct: false }>> {
    this.assertUploadable(path, size);

    // Replacing a file is a different act from adding one: an upload that did
    // not ask to replace does not get to.
    if (!overwrite && (await this.existingMedia([path])).has(path)) throw occupied(path);

    return { direct: false, lfs: false };
  }

  private assertUploadable(path: string, size: number): string {
    checked(413, () => assertWithinSizeLimit(size, this.options.library));

    return this.mediaRepoPath(path);
  }

  /**
   * Where a repository library's own writes are checked before bytes reach a backend.
   * Every backend claims a new path atomically, so no listing is needed here.
   */
  async uploadMedia(path: string, upload: MediaUpload, overwrite: boolean): Promise<void> {
    try {
      await this.writeMedia(this.assertUploadable(path, upload.size), upload, overwrite);
    } catch (error) {
      if (!overwrite && error instanceof StaleWriteError) throw occupied(path);

      throw error;
    }
  }

  async renameMedia(oldPath: string, newPath: string): Promise<void> {
    const from = this.mediaRepoPath(oldPath);
    const to = this.mediaRepoPath(newPath);

    if (from === to) return;

    return this.moveMedia(from, to);
  }

  async deleteMedia(path: string): Promise<void> {
    return this.removeMedia(this.mediaRepoPath(path));
  }

  abstract readMedia(path: string): Promise<MediaContent>;

  /** The paths alone, which a backend may list without the sizes `listMedia` adds. */
  protected listPaths(): Promise<{ path: string }[]> {
    return this.listMedia();
  }

  async existingMedia(paths: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(paths);

    return new Set(
      (await this.listPaths()).map(({ path }) => path).filter((path) => wanted.has(path)),
    );
  }

  /**
   * A repository library has no trash, and needs none: a deletion here is a
   * commit on the draft branch, so the file is still in git, recoverable by
   * discarding the changeset before it publishes, and in history for good
   * afterwards. An object store keeps no history, which is the whole reason the
   * other library has a trash at all.
   */
  async listTrash(): Promise<TrashedFile[]> {
    return [];
  }

  restoreMedia(): Promise<never> {
    return Promise.reject(new HttpError(untrashable, 400));
  }

  purgeTrash(): Promise<never> {
    return Promise.reject(new HttpError(untrashable, 400));
  }

  /**
   * Lowers repository paths into library files, dropping strays in the media
   * directory. Takes the backend's own listing shape rather than `MediaFile`s, so
   * a whole-repository tree costs no allocation for the paths it discards.
   */
  protected mediaFiles(
    files: Iterable<{ path: string; size?: number; version?: string }>,
  ): MediaFile[] {
    return Iterator.from(files)
      .flatMap((file) => {
        const path = stripMediaPrefix(file.path, this.mediaDirectory);

        return path != null && isLibraryFile(path, this.options.library.extensions)
          ? [{ path, size: file.size ?? 0, ...(file.version && { version: file.version }) }]
          : [];
      })
      .toArray();
  }

  private schema(collection: string): CollectionManifestEntry {
    const col = this.schemas[collection];

    if (!col) throw new Error(`Unknown collection: ${collection}`);

    return col;
  }

  // --- File collection helpers ---

  protected isFileCollection(collection: string): boolean {
    return this.schemas[collection]?.loaderType === "file";
  }

  protected getFileLoaderPath(collection: string): string | null {
    return this.schemas[collection]?.loaderFileName ?? null;
  }

  /**
   * The format of a file collection's container. It is the loader's own file
   * name, so an unknown extension means the loader is one the CMS cannot read
   * rather than a caller mistake; JSON is the reading that parses most of them.
   */
  protected containerFormat(loaderFileName: string): EntryFormat {
    return asEntryFormat(getFileExtension(loaderFileName)) ?? "json";
  }

  /**
   * The container file as it stands, or an empty one when it does not exist yet
   * (or is not a file collection at all). Every read of one goes through here,
   * so the listing, the layout and a write all see the same parse.
   */
  private readFileCollection(collection: string): Promise<FileCollection> {
    return memoized(this.containers, collection, () => this.loadFileCollection(collection));
  }

  private async loadFileCollection(collection: string): Promise<FileCollection> {
    const path = this.getFileLoaderPath(collection);
    const format = path ? this.containerFormat(path) : "json";
    const empty: FileCollection = {
      path: path ?? "",
      format,
      entries: new Map(),
      layout: "object",
    };

    if (!path) return empty;

    try {
      const { content, version } = await this.fetchFileContent(path);

      return { path, format, version, ...parseMultiEntryFile(content, format) };
    } catch (error) {
      if (!isNotFound(error)) throw error;

      return empty;
    }
  }

  /**
   * How a file collection stores its entries, which decides whether they can be
   * reordered, and the version a reorder has to be based on.
   */
  async getFileLayout(collection: string): Promise<FileCollectionInfo> {
    const { layout, version } = await this.readFileCollection(collection);

    return { layout, ...(version && { version }) };
  }

  private async listFileCollectionEntries(collection: string): Promise<EntryMeta[]> {
    const { entries, format, path } = await this.readFileCollection(collection);

    return entries
      .keys()
      .map((id) => ({ id, collection, format, path }))
      .toArray();
  }

  /**
   * An entry's own file written with `entry`. When it `replaces` the stored
   * file, the content is that file edited, so the save changes nothing else.
   */
  private async editEntryFile(
    path: string,
    entry: SaveEntryRequest,
    schema: FieldSchema | null,
    replaces: boolean,
  ): Promise<{ path: string; content: string; version?: string }> {
    let source: string | undefined;

    try {
      if (replaces) source = (await this.fetchFileContent(path)).content;
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }

    const data =
      entry.format === "toml"
        ? restoreTomlDates(entry.data, source && parseContent(source, "toml").data, schema)
        : entry.data;

    return { path, content: serializeContent(data, entry.body, entry.format, source) };
  }

  /**
   * A file collection rewritten by `mutate`, as the path and content to write.
   * All three ways to change one (upsert, remove, reorder) are the same
   * read-modify-serialize, so they differ only in the mutation.
   */
  protected async editFileCollection(
    collection: string,
    mutate: (entries: FileEntries, format: EntryFormat) => FileEntries | void,
  ): Promise<{ path: string; content: string; version?: string }> {
    const { path, format, version, ...file } = await this.readFileCollection(collection);
    const edited = new Map(file.entries);

    return {
      path,
      content: serializeMultiEntryFile(
        { ...file, entries: mutate(edited, format) ?? edited },
        format,
      ),
      version,
    };
  }
}

/**
 * Shared lifecycle for backends that commit to a per-user branch (cms/<username>)
 * and integrate it into a default branch via a pull/merge request.
 *
 * The branch name comes from the session rather than from a provider lookup, and
 * whether it exists is resolved at most once per request. There is no cross-request
 * cache: an instance may be reused by a different editor, or not reused at all.
 */
export abstract class BranchedStorage extends StorageBase {
  /**
   * The *lookup*, not its answer, so the several reads one batched request makes
   * share it rather than each firing their own before the first resolves.
   */
  private branchExistsCache: Promise<boolean> | null = null;

  protected readonly publishMode: PublishMode;
  protected readonly builds: BuildMode;
  private readonly deploymentStatus: string | undefined;
  protected readonly branch: string;

  constructor(options: StorageOptions, { publishMode, builds, deploymentStatus }: BranchOptions) {
    super(options);
    this.publishMode = publishMode;
    this.builds = builds;
    this.deploymentStatus = deploymentStatus;
    this.branch = `${BRANCH_PREFIX}${options.login}`;
  }

  /** A commit message for the draft branch, which on-demand builds mark for hosts and CI to skip. */
  protected draftMessage(message: string): string {
    return this.builds === "on-demand" ? `${SKIP_BUILD} ${message}` : message;
  }

  protected abstract get defaultBranch(): string;
  protected abstract checkBranchExists(branch: string): Promise<boolean>;
  protected abstract findOpenChangeRequest(branch: string): Promise<ChangeRequestSummary | null>;
  protected abstract createChangeRequest(branch: string): Promise<ChangeRequestSummary>;
  protected abstract closeChangeRequest(id: number): Promise<void>;
  protected abstract acceptChangeRequest(request: ChangeRequestSummary): Promise<void>;
  protected abstract deleteUserBranch(branch: string): Promise<void>;
  protected abstract doUpdate(branch: string, message: string): Promise<void>;
  protected abstract computeBehind(branch: string): Promise<number>;
  /** Files the draft branch changes relative to the default branch. */
  protected abstract diffAgainstDefault(branch: string): Promise<FileChange[]>;
  protected abstract readHead(branch: string): Promise<BranchHead>;
  /** The branch's head with the commit statuses and check runs on it, a missing branch not found. */
  protected abstract readChecks(
    branch: string,
  ): Promise<{ head: BranchHead; checks: CommitCheck[] }>;

  // --- Git LFS ---
  //
  // The provider stores what it is given, so a media path `.gitattributes`
  // routes through LFS is encoded here: its bytes go to the LFS server and the
  // commit carries the pointer, exactly what `git lfs` does on a push.

  /** The git host's LFS server, reached with the editor's own token. */
  protected abstract readonly lfsRemote: LfsRemote;
  protected abstract commitMedia(
    repoPath: string,
    bytes: Uint8Array<ArrayBuffer>,
    overwrite: boolean,
  ): Promise<void>;

  /** The draft branch's `.gitattributes`, read at most once per request. */
  private readonly attributes = new Map<string, Promise<((path: string) => boolean) | null>>();
  /** The LFS client of the draft branch's `.lfsconfig`, read at most once per request. */
  private readonly lfsClients = new Map<string, Promise<LfsClient>>();

  /** A file at the root of the draft branch, empty where there is none. */
  private async readRootFile(path: string): Promise<string> {
    return (await found(this.fetchFileContent(path)))?.content ?? "";
  }

  private async isLfsTracked(path: string): Promise<boolean> {
    const tracked = await memoized(this.attributes, ".gitattributes", async () =>
      lfsMatcher(await this.readRootFile(".gitattributes")),
    );

    return tracked?.(path) ?? false;
  }

  /** The LFS servers `.lfsconfig` names, the git host's own where it names none. */
  private lfs(): Promise<LfsClient> {
    return memoized(this.lfsClients, ".lfsconfig", async () => {
      const config = parseLfsConfig(await this.readRootFile(".lfsconfig"));

      return new LfsClient(configuredRemote(this.lfsRemote, config));
    });
  }

  /** The object `content` points to, from the LFS server `.lfsconfig` names, or null where it is no pointer. */
  protected async servePointer(content: string, version: string): Promise<MediaContent | null> {
    const pointer = parsePointer(content);

    return pointer && { ...(await (await this.lfs()).serve(pointer)), version };
  }

  /** The ticket tells the admin whether to name the file by its SHA-256, which LFS needs up front. */
  override async beginUpload(
    path: string,
    size: number,
    overwrite: boolean,
  ): Promise<Extract<UploadTicket, { direct: false }>> {
    const [ticket, lfs] = await Promise.all([
      super.beginUpload(path, size, overwrite),
      this.isLfsTracked(this.mediaRepoPath(path)),
    ]);

    return { ...ticket, lfs };
  }

  protected async writeMedia(
    repoPath: string,
    { body, size, sha256 }: MediaUpload,
    overwrite: boolean,
  ): Promise<void> {
    if (!(await this.isLfsTracked(repoPath))) {
      await this.commitMedia(repoPath, await new Response(body).bytes(), overwrite);

      return;
    }

    if (!sha256) {
      await body.cancel();

      throw new HttpError(`"${repoPath}" is stored with Git LFS, which needs its SHA-256.`, 400);
    }

    const object = { oid: sha256, size };

    await (await this.lfs()).upload(object, body);
    await this.commitMedia(repoPath, new TextEncoder().encode(formatPointer(object)), overwrite);
  }

  protected changeRequestTitle(branch: string): string {
    return `CMS draft (${branch})`;
  }

  protected changeRequestBody(branch: string): string {
    return `Opened automatically by Astronaut CMS. Delete the \`${branch}\` branch to discard all pending changes.`;
  }

  protected markBranchExists(exists: boolean): void {
    this.branchExistsCache = Promise.resolve(exists);
  }

  protected branchExists(): Promise<boolean> {
    // A failed lookup must not become what every later call reads: it is dropped
    // so the next one asks again rather than inheriting the rejection.
    this.branchExistsCache ??= this.checkBranchExists(this.branch).catch((err: unknown) => {
      this.branchExistsCache = null;

      throw err;
    });

    return this.branchExistsCache;
  }

  protected async readRef(): Promise<string> {
    return (await this.branchExists()) ? this.branch : this.defaultBranch;
  }

  async publish(): Promise<void> {
    if (!(await this.branchExists())) return;

    // Reviewers judge a pull request by its checks, which marked drafts never start.
    if (this.publishMode === "pull-request") await this.buildBranch();

    const cr =
      (await this.findOpenChangeRequest(this.branch)) ??
      (await this.createChangeRequest(this.branch));

    if (this.publishMode === "pull-request") return;

    try {
      await this.acceptChangeRequest(cr);
    } catch (err) {
      throw mapMergeError(err);
    }

    await this.dropBranch();
  }

  async update(): Promise<void> {
    if (!(await this.branchExists())) return;

    await this.doUpdate(
      this.branch,
      this.draftMessage(`Merge ${this.defaultBranch} into ${this.branch}`),
    );
    this.invalidate();
  }

  async discard(): Promise<void> {
    if (await this.branchExists()) await this.dropBranch();
  }

  /**
   * Retires the draft branch and any change request on it, which is what both
   * discarding a changeset and publishing one come down to. Publishing has to
   * ask for it too: only GitLab removes the source branch as part of accepting,
   * so without this the branch would outlive the changeset on GitHub.
   */
  private async dropBranch(): Promise<void> {
    const cr = await this.findOpenChangeRequest(this.branch);

    if (cr) {
      try {
        await this.closeChangeRequest(cr.id);
      } catch (err) {
        if (await this.findOpenChangeRequest(this.branch)) throw err;
      }
    }

    try {
      await this.deleteUserBranch(this.branch);
    } catch (err) {
      if (await this.checkBranchExists(this.branch)) throw err;
    }

    this.markBranchExists(false);
    this.invalidate();
  }

  // The draft branch is the changeset: everything on it is pending, and publish
  // and discard act on all of it at once.
  async getChanges(): Promise<FileChange[]> {
    return (await this.branchExists()) ? this.diffAgainstDefault(this.branch) : [];
  }

  async getStatus(): Promise<BranchStatus> {
    if (!(await this.branchExists())) return { branch: "", behind: 0 };

    const status: BranchStatus = {
      branch: this.branch,
      behind: await this.computeBehind(this.branch),
    };

    if (this.publishMode === "pull-request") {
      const cr = await this.findOpenChangeRequest(this.branch);

      if (cr) status.changeRequestUrl = cr.url;
    }

    return status;
  }

  // Without asking whether the branch exists first: the admin polls this on its
  // own, so the lookup would cost a round trip every time, and a missing branch
  // answers not found anyway.
  async getDeployment(target: DeploymentTarget): Promise<Deployment | null> {
    const preview = target === "preview";
    const read = await found(this.readChecks(preview ? this.branch : this.defaultBranch));

    if (!read) return null;

    // Only the draft branch is built on request, see `buildBranch`.
    const head = { onRequest: preview && isMarked(read.head), date: read.head.date };

    return deploymentOf(head, read.checks, this.deploymentStatus);
  }

  // A head without the marker builds already, so nothing is added on top of it.
  async buildBranch(): Promise<void> {
    const head = await found(this.readHead(this.branch));

    if (head && isMarked(head)) await head.commitEmpty(BUILD_MESSAGE);
  }
}
