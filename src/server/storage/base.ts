import { dirname, join } from "pathe";
import { rebased, rewriteEntry } from "@/server/rewrite";
import { contentDate, repoMediaWriteError } from "@/shared/validation";
import type {
  Draft,
  MediaBackend,
  MediaContent,
  MediaUpload,
  BuildMode,
  EntryEdit,
  StorageBackend,
  StoredEntryMeta,
  UploadTicket,
} from "@/server/storage/types";
import {
  found,
  getErrorStatus,
  MergeConflictError,
  versioned,
  type Precondition,
  type VersionedContent,
} from "@/server/storage/types";
import type {
  TrashedFile,
  CollectionManifest,
  CollectionManifestEntry,
  DataFormat,
  EntryMeta,
  EntryContent,
  SaveEntryRequest,
  MediaFile,
  FileCollectionInfo,
  ChangeDetail,
  ReviewFile,
  FileChange,
  CommitCheck,
  Deployment,
  DeploymentTarget,
  SourceContent,
} from "@/shared/types";
import {
  dataFormatOf,
  entryCandidates,
  entryFilePath,
  entryTitle,
  globEntry,
  globRoots,
  type EntryFormat,
} from "@/shared/types";
import { weakMemo } from "@/shared/memo";
import {
  parseContent,
  parseMultiEntryFile,
  serializeContent,
  serializeMultiEntryFile,
  type EntryOrigin,
  type FileEntries,
  type MultiEntryFile,
} from "@/shared/content-parser";
import {
  assertEntryOptional,
  assertEntryWritable,
  assertSourceWritable,
  type ContentSource,
  type MediaSource,
} from "@/server/validation";
import {
  isLibraryFile,
  type ClientMediaConfig,
  type MediaLibraryId,
  type WorkingTreeLibrary,
} from "@/shared/media";
import { isRecord, type ComponentSchemaMap, type FieldSchema } from "@/shared/field-schema";
import { activeVariant } from "@/shared/field-to-zod";
import { isWithinDir, projectPath, stripMediaPrefix } from "@/shared/paths";
import { changesetDigest } from "@/shared/digest";
import { HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";
import type { ByteRange } from "@/shared/http";
import { ContentValidationError, diagnostic, type DiagnosticPath } from "@/shared/diagnostics";
import { assertLibraryPath, assertSize, occupied } from "@/server/library-path";
import { formatPointer, LfsClient, lfsMatcher, parsePointer, type LfsRemote } from "@/server/lfs";

const untrashable =
  "This library keeps its deletions in the changeset rather than a trash. Discard the pending changes to bring a deleted file back.";

// The marker leads the message, since Cloudflare Pages only reads it as a prefix.
// GitHub Actions, GitLab CI, Netlify and Cloudflare Workers Builds read it anywhere.
const SKIP_BUILD = "[skip ci]";

/** The message of the empty commit that starts a build of the draft branch. */
const BUILD_MESSAGE = "Build preview";

/** The change request a publication goes through, and its squashed commit. */
export const PUBLISH_TITLE = "Publish CMS changes";

/** A host reports a new head within seconds, so one unreported for longer has none building it. */
const UNREPORTED_WINDOW = 5 * 60_000;

/** The head of a branch, and how to commit nothing on top of it. */
export interface BranchHead {
  sha: string;
  message: string;
  /** When the head was committed, in milliseconds since the epoch. */
  date: number;
  /** Commits nothing on top of the head, so the host builds what the branch holds. */
  commitEmpty(message: string): Promise<string>;
  /** The commit below, where the head has exactly one. */
  parent?: string;
  /** Whether the head changes nothing against its parent. */
  isEmpty(): Promise<boolean>;
}

/** A commit the draft is merged at, dated to tell whether checks could have reported on it yet. */
export type Revision = Pick<BranchHead, "sha" | "date">;

const entryNotFound = (collection: string, id: string): HttpError =>
  new HttpError(`Entry not found: ${collection}/${id}`, "notFound");

/** The refusal of a create or rename onto an id another entry already has. */
const entryExists = (collection: string, id: string): HttpError =>
  new HttpError(`An entry ${collection}/${id} already exists.`, "occupied");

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

/**
 * Restore the dates lost when entry data passed through the JSON API, which
 * YAML and TOML write as dates, and as strings only what is no date.
 */
function restoreDates<T>(
  value: T,
  previous: unknown,
  schema: FieldSchema | null | undefined,
  path: DiagnosticPath = [],
): T {
  const field = schema?.type === "union" ? activeVariant(schema, value) : (schema ?? undefined);
  const restore = (item: unknown, old: unknown, key: string | number): unknown =>
    restoreDates(item, old, childSchema(field, key), [...path, key]);

  if (typeof value === "string" && (previous instanceof Date || field?.type === "date")) {
    const date = contentDate(value, field?.type !== "date");

    if (date) return date as T;
    if (field?.type !== "date") return value;

    throw new ContentValidationError([diagnostic("Expected a date.", path)]);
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

/** `data` with its dates restored, see {@link restoreDates}, which JSON has none of. */
function storedData(
  format: EntryFormat,
  data: Record<string, unknown>,
  previous: () => unknown,
  schema: FieldSchema | null | undefined,
): Record<string, unknown> {
  return format === "json" ? data : restoreDates(data, previous(), schema);
}

/** Base64 as UTF-8 text, a malformed sequence replaced unless `fatal`. */
export const base64Text = (content: string, fatal = false): string =>
  new TextDecoder("utf-8", { fatal }).decode(Uint8Array.fromBase64(content));

/**
 * File contents as both providers hand them back. Decoded strictly, so a file
 * that is not UTF-8 is refused rather than corrupted by a save.
 */
export function fromBase64(content: string, path: string): string {
  try {
    return base64Text(content, true);
  } catch {
    throw new HttpError(`"${path}" is not UTF-8 text, so the CMS cannot edit it.`, "invalid");
  }
}

/** Refuses to publish anything but the changeset the editor reviewed, which `digest` names. */
export async function assertReviewed(
  changes: readonly FileChange[],
  digest: string,
): Promise<void> {
  if (digest !== (await changesetDigest(changes))) throw changedAfterReview();
}

/** The changeset moved on after the editor reviewed it. */
export const changedAfterReview = (): HttpError =>
  new HttpError("The changes were updated after your review. Review them again.", "staleChangeset");

export const incompleteComparison = (): HttpError =>
  new HttpError(
    "Some changes could not be verified. Reload the changes and try again.",
    "upstream",
  );

const REFUSALS = {
  pending: "The website is still checking the changes.",
  awaitingApproval: "The changes are waiting for approval.",
  outdated: "The website changed in the meantime. Update the draft first.",
  blocked: "A rule of the repository declined the changes.",
} as const;

type Refusal = keyof typeof REFUSALS;

/**
 * What the state of a declined change request means for the editor, by GitHub's
 * `mergeable_state` and GitLab's `detailed_merge_status`. Anything not listed
 * is a rule only the site owner can change.
 */
const MERGE_STATES: Partial<Record<string, Refusal | "mergeConflict">> = {
  unknown: "pending",
  checking: "pending",
  unchecked: "pending",
  preparing: "pending",
  ci_still_running: "pending",
  not_approved: "awaitingApproval",
  requested_changes: "awaitingApproval",
  discussions_not_resolved: "awaitingApproval",
  behind: "outdated",
  need_rebase: "outdated",
  dirty: "mergeConflict",
  conflict: "mergeConflict",
};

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

/** One blob of a repository tree, reduced to what a listing needs. */
export interface TreeFile {
  path: string;
  size?: number;
  /** The blob hash, which names the contents and so can address them. */
  version?: string;
}

/**
 * What one commit does to one path: writes `content` there, or moves the file at
 * `from` there, rewritten with `content` where both are given. `version` is what
 * the file written, or moved, has to be at.
 */
export interface FileWrite {
  path: string;
  content?: string;
  from?: string;
  version?: string;
}

/**
 * A file collection's container rewritten by `mutate`, at `version` where one is
 * named, which a rename changes along with the entries it updates.
 */
interface ContainerChange {
  collection: string;
  version?: string;
  origin?: EntryOrigin;
  mutate: (entries: FileEntries) => FileEntries | void;
}

/** A file collection's container, parsed. */
interface FileCollection extends MultiEntryFile {
  path: string;
  format: DataFormat;
  /** The container's version, which is every one of its entries' version too. */
  version?: string;
}

/** Rewrite a snapshot, preserving the original data until the write succeeds. */
function editFileCollection(
  file: FileCollection,
  mutate: (entries: FileEntries) => FileEntries | void,
): string {
  const entries = new Map(file.entries);

  return serializeMultiEntryFile({ ...file, entries: mutate(entries) ?? entries }, file.format);
}

/** Everything a backend needs that is not the provider credential itself. */
export interface StorageOptions {
  loadCollections: ContentSource["loadCollections"];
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
  /** Reads the default branch, which the live site is built from, rather than the draft. Never written. */
  published?: boolean;
}

/** How a Git backend's draft branch is published and built. */
export interface BranchOptions {
  builds: BuildMode;
  /** The names of the checks that report a deployment, only they can confirm one. */
  deploymentChecks: readonly string[];
}

/**
 * The directories glob collections are listed from, one inside another folded
 * into it, so a subtree two collections read from is listed once.
 */
const foldedRoots = weakMemo((collections: CollectionManifest): string[] => {
  const dirs = new Set(
    Object.values(collections).flatMap((col) =>
      globRoots(col).flatMap(({ path, file }) => (file ? [] : [path])),
    ),
  );

  return [...dirs].filter(
    (dir) => !dirs.values().some((other) => other !== dir && isWithinDir(dir, other)),
  );
});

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
  names: readonly string[],
  now = Date.now(),
): Deployment {
  const relevant = checks.filter((check) => names.includes(check.name));
  const failed = relevant.find((check) => check.state === "failure");

  if (failed) return { state: "failure", url: failed.url && buildLogUrl(failed.url) };

  if (relevant.some((check) => check.state === "pending")) return { state: "pending" };

  if (relevant.length) return { state: "success" };

  if (head.onRequest) return { state: "idle" };

  return { state: now - head.date < UNREPORTED_WINDOW ? "queued" : "unknown" };
}

function buildLogUrl(value: string): string | undefined {
  const url = URL.parse(value);

  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : undefined;
}

/** Source text is bounded so an unusually large change cannot stall the review. */
export const MAX_REVIEW_BYTES = 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 128 * 1024;

function reviewText(bytes: Uint8Array): string | undefined {
  if (bytes.length > MAX_REVIEW_BYTES || bytes.includes(0)) return undefined;

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Only recognised raster images may be displayed inline by the change reviewer. */
function rasterMime(bytes: Uint8Array): string | undefined {
  const startsWith = (signature: readonly number[], offset = 0): boolean =>
    signature.every((byte, index) => bytes[offset + index] === byte);

  if (startsWith([137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (startsWith([255, 216, 255])) return "image/jpeg";
  if (startsWith([71, 73, 70, 56, 55, 97]) || startsWith([71, 73, 70, 56, 57, 97]))
    return "image/gif";
  if (startsWith([82, 73, 70, 70]) && startsWith([87, 69, 66, 80], 8)) return "image/webp";

  return undefined;
}

export function reviewFile(bytes: Uint8Array, url?: string): ReviewFile {
  const mime = bytes.length <= MAX_INLINE_IMAGE_BYTES ? rasterMime(bytes) : undefined;

  return {
    text: mime ? undefined : reviewText(bytes),
    image: mime ? `data:${mime};base64,${bytes.toBase64()}` : undefined,
    size: bytes.length,
    url,
  };
}

export interface ReviewObject {
  id: string;
  mode: string;
}

/** Providers cap their diff APIs. Object identity still identifies every changed path. */
export function compareReviewTrees(
  before: ReadonlyMap<string, ReviewObject>,
  after: ReadonlyMap<string, ReviewObject>,
  reported: readonly FileChange[] = [],
): FileChange[] {
  const provided = new Map(reported.map((change) => [change.path, change]));
  const moved = new Set<string>();
  const changes = after
    .entries()
    .flatMap(([path, next]): FileChange[] => {
      const old = before.get(path);

      if (old?.id === next.id && old.mode === next.mode) return [];

      const hint = provided.get(path);
      const previousPath = !old && hint?.previousPath;
      const source = previousPath && !after.has(previousPath) && before.get(previousPath);

      if (previousPath && source) {
        moved.add(previousPath);

        return [{ path, kind: "renamed", previousPath }];
      }

      return [{ path, kind: old ? "modified" : "added" }];
    })
    .toArray();

  for (const path of before.keys()) {
    if (!after.has(path) && !moved.has(path)) {
      changes.push({ path, kind: "deleted" });
    }
  }

  return changes;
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
  private readonly listings = new Map<string, Promise<StoredEntryMeta[]>>();
  /** Each file this request read, so a lookup that probed it and the read after it share one fetch. */
  private readonly reads = new Map<string, Promise<VersionedContent>>();

  constructor(options: StorageOptions) {
    this.options = options;
    this.schemas = options.collections;
    this.mediaDirectory = options.library.directory;
  }

  /** Only the listings are needed, so this never grants writes to a library it does not own. */
  useMediaLibraries(libraryOf: (library: MediaLibraryId) => MediaSource): void {
    this.libraryOf = libraryOf;
  }

  listEntries(collection: string): Promise<StoredEntryMeta[]> {
    return memoized(this.listings, collection, async () => {
      const col = this.schemas[collection];

      // Only the site's parser knows the entries of a source collection.
      if (!col || col.loaderType === "source") return [];

      if (this.isFileCollection(collection)) return this.listFileCollectionEntries(collection);

      return Iterator.from(await this.globPaths(col))
        .flatMap((file) => {
          const entry = globEntry(col, file.path);

          return entry
            ? [{ ...entry, collection, ...(file.version && { blob: file.version }) }]
            : [];
        })
        .toArray();
    });
  }

  /**
   * Repository paths at or below a glob collection's `globRoots`, of which the
   * listing keeps the files its loader loads.
   */
  protected abstract globPaths(col: CollectionManifestEntry): Promise<Iterable<TreeFile>>;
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
  /**
   * Writes every one of `writes` in one atomic commit, refusing it whole where a
   * file is no longer at its version or a move finds its destination occupied.
   */
  protected abstract commitFiles(writes: readonly FileWrite[], message: string): Promise<void>;
  /** The content of a repository file, by project-relative path. */
  protected abstract fetchFileContent(path: string): Promise<VersionedContent>;

  /** Runs a write, after which what this request read is stale whether it landed or not. */
  protected async invalidating<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } finally {
      this.invalidate();
    }
  }

  private persist(
    path: string,
    content: string,
    message: string,
    precondition?: Precondition,
  ): Promise<string | undefined> {
    return this.invalidating(() => this.commitFile(path, content, message, precondition));
  }

  /** Drops the files and listings this request read, which a write has made stale. */
  protected invalidate(): void {
    this.containers.clear();
    this.listings.clear();
    this.reads.clear();
  }

  /** A repository file, fetched at most once between writes. */
  protected readFile(path: string): Promise<VersionedContent> {
    return memoized(this.reads, path, () => this.fetchFileContent(path));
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

  abstract publish(digest: string): Promise<void>;
  abstract update(): Promise<void>;
  abstract discard(digest: string): Promise<void>;
  abstract getDeployment(target: DeploymentTarget): Promise<Deployment | null>;
  abstract buildBranch(retry?: boolean): Promise<void>;
  abstract getChanges(): Promise<Draft>;
  abstract getChangeDetail(path: string, digest: string): Promise<ChangeDetail>;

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
    origin?: EntryContent,
  ): Promise<string | undefined> {
    const col = this.schema(collection);
    // An existing entry keeps its file, whose name astro may have slugged into
    // the id, so a new one also has to be absent from the listing.
    const container = this.isFileCollection(collection)
      ? await this.readFileCollection(collection)
      : undefined;
    const stored = container ? undefined : await this.storedEntry(collection, id);
    const replace = stored && !data.createOnly;
    const format = container?.format ?? data.format;

    if (replace && stored.format !== format) {
      throw new ContentValidationError([
        diagnostic(`The entry is stored as ${stored.format}, which a save cannot change.`),
      ]);
    }

    const path = container?.path || (replace ? stored.path : entryFilePath(col, id, format));

    if (data.createOnly && (container?.entries.has(id) || (stored && stored.path !== path))) {
      throw entryExists(collection, id);
    }

    // A copy is written over the text of its origin.
    const sourcePath = replace ? path : container ? undefined : origin?.path;
    const source = sourcePath && (await found(this.readFile(sourcePath)))?.content;
    const values = storedData(
      format,
      data.data,
      () => (container ? container.entries.get(id) : source && parseContent(source, format).data),
      col.schema,
    );

    await assertEntryWritable(this.contentSource, {
      col,
      id,
      path,
      format,
      data: values,
      body: data.body,
    });

    const content = container
      ? editFileCollection(
          { ...container, origin: origin && { from: origin.id, id, isCopy: true } },
          (entries) => entries.set(id, values),
        )
      : serializeContent(values, data.body, format, source);

    // A new entry claims its path by requiring it to be absent. In a file
    // collection the path is the container, which may well exist already.
    // The entry inside it is what has to be new, and the rewrite above checked
    // that, so the claim there is on the container's version instead.
    //
    // That version is only ever adopted for a new entry: an ordinary save of a
    // file collection carries the version the editor was given or none at all,
    // and none means last-write-wins, as it does everywhere else.
    const version = data.expectedVersion ?? (data.createOnly ? container?.version : undefined);
    const precondition: Precondition | undefined =
      version !== undefined ? { version } : data.createOnly ? { absent: true } : undefined;

    return this.persist(path, content, `Update ${collection}/${id}`, precondition);
  }

  async deleteEntry(collection: string, id: string, expectedVersion?: string): Promise<void> {
    const message = `Delete ${collection}/${id}`;

    assertEntryOptional(this.schema(collection), id);

    if (this.isFileCollection(collection)) {
      const file = await this.readFileCollection(collection);
      const content = editFileCollection(file, (entries) => {
        entries.delete(id);
      });

      await this.persist(file.path, content, message, versioned(expectedVersion));

      return;
    }

    const stored = await this.storedEntry(collection, id);

    if (!stored) throw entryNotFound(collection, id);

    await this.invalidating(() => this.removeFile(stored.path, message, expectedVersion));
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

    const file = await this.readFileCollection(collection);
    const content = editFileCollection(
      file,
      (entries) =>
        new Map(
          new Set(ids)
            .union(entries)
            .values()
            .filter((id) => entries.has(id))
            .map((id) => [id, entries.get(id)!]),
        ),
    );

    await this.persist(file.path, content, `Reorder ${collection}`, versioned(expectedVersion));
  }

  async getEntry(collection: string, id: string): Promise<EntryContent> {
    const stored = await this.storedEntry(collection, id);

    if (!stored) throw entryNotFound(collection, id);

    return this.readEntry(stored);
  }

  async readEntry({ collection, id, path, format }: EntryMeta): Promise<EntryContent> {
    if (this.isFileCollection(collection)) {
      const { entries, version } = await this.readFileCollection(collection);
      const data = entries.get(id);

      if (!data) throw entryNotFound(collection, id);

      return { id, path, data, body: "", format, ...(version && { version }) };
    }

    const { content, version } = await this.readFile(path);
    const { data, body } = parseContent(content, format);

    return { id, path, data, body, format, ...(version && { version }) };
  }

  /** A copy under a new id, which works uniformly because saveEntry branches on layout. */
  async duplicateEntry(collection: string, sourceId: string, targetId: string): Promise<void> {
    const col = this.schema(collection);

    assertEntryOptional(col, targetId);

    const entry = await this.getEntry(collection, sourceId);
    const target = entryFilePath(col, targetId, entry.format);
    const { data, body, format } = rewriteEntry(col, entry, rebased(entry.path, target)) ?? entry;

    await this.saveEntry(collection, targetId, { data, body, format, createOnly: true }, entry);
  }

  /**
   * In a glob collection the entry's file is moved in one atomic step. In a file
   * collection both entries share one container, so it is one rewrite that keeps
   * the entry where it was, since its position may be the collection's order.
   */
  async renameEntry(
    collection: string,
    oldId: string,
    newId: string,
    expectedVersion?: string,
    edits: readonly EntryEdit[] = [],
  ): Promise<void> {
    if (oldId === newId) return;

    const col = this.schema(collection);

    assertEntryOptional(col, oldId);

    const inContainer = this.isFileCollection(collection);
    const [entry, taken] = await Promise.all([
      this.getEntry(collection, oldId),
      !inContainer && this.storedEntry(collection, newId),
    ]);
    // The container stays where it is, a glob entry's file takes the new id's name.
    const target = inContainer ? entry.path : entryFilePath(col, newId, entry.format);

    const own = edits.find((edit) => edit.collection === collection && edit.id === oldId);
    const moved = rewriteEntry(col, own ?? entry, rebased(entry.path, target));

    await assertEntryWritable(this.contentSource, {
      ...(moved ?? own ?? entry),
      col,
      id: newId,
      path: target,
    });

    const message = `Rename ${collection}/${oldId} to ${newId}`;

    if (inContainer) {
      await this.commitEdits(edits, message, {
        container: {
          collection,
          version: expectedVersion,
          origin: { from: oldId, id: newId, isCopy: false },
          mutate: (entries) => {
            if (entries.has(newId)) throw entryExists(collection, newId);

            return new Map(
              entries.entries().map(([id, item]) => [id === oldId ? newId : id, item]),
            );
          },
        },
      });

      return;
    }

    if (taken) throw entryExists(collection, newId);

    const changes = moved ? [...edits.filter((edit) => edit !== own), moved] : edits;

    await this.commitEdits(changes, message, {
      move: { path: target, from: entry.path, version: expectedVersion },
    });
  }

  async updateReferences(
    edits: readonly EntryEdit[],
    message: string,
    media?: { from: string; to: string },
  ): Promise<void> {
    const from = media && this.mediaRepoPath(media.from);
    const to = media && this.mediaRepoPath(media.to);
    const move = from && to && from !== to ? { path: to, from } : undefined;

    if (media && move) {
      this.assertWritableMediaPath(media.to);
      await this.assertMediaMove(move.from, move.path);
    }

    await this.commitEdits(edits, message, { move });
  }

  protected async assertMediaMove(_from: string, _to: string): Promise<void> {}

  /**
   * Writes `edits` with the file `move` moves or the `container` it rewrites in one commit,
   * a moved file carrying its own edit, so an entry referencing itself is renamed and rewritten at once.
   */
  private async commitEdits(
    edits: readonly EntryEdit[],
    message: string,
    { move, container }: { move?: FileWrite; container?: ContainerChange } = {},
  ): Promise<void> {
    const inContainers = Map.groupBy(
      edits.filter((edit) => this.isFileCollection(edit.collection)),
      (edit) => edit.collection,
    );

    if (container && !inContainers.has(container.collection)) {
      inContainers.set(container.collection, []);
    }

    const writes: FileWrite[] = await Promise.all([
      ...edits
        .filter((edit) => !this.isFileCollection(edit.collection))
        .map(async (edit) => {
          const source = (await found(this.readFile(edit.path)))?.content;
          const content = serializeContent(edit.data, edit.body, edit.format, source);

          return edit.path === move?.from
            ? { ...move, content }
            : { path: edit.path, content, version: edit.version };
        }),
      ...inContainers.entries().map(async ([collection, group]) => {
        const own = container?.collection === collection ? container : undefined;
        const file = await this.readFileCollection(collection);
        const content = editFileCollection({ ...file, origin: own?.origin }, (entries) => {
          for (const edit of group) entries.set(edit.id, edit.data);

          return own?.mutate(entries);
        });

        return { path: file.path, content, version: own?.version ?? file.version };
      }),
    ]);

    if (move && !writes.some((write) => write.from === move.from)) writes.push(move);

    if (writes.length > 0) await this.invalidating(() => this.commitFiles(writes, message));
  }

  /**
   * The entry as stored, or undefined when there is none. A glob entry is
   * nearly always at the path its id spells, which is probed first, so only a
   * miss (a new entry, or a file astro slugged into the id) lists the collection.
   */
  private async storedEntry(collection: string, id: string): Promise<EntryMeta | undefined> {
    const col = this.schemas[collection];
    const listed = async () =>
      (await this.listEntries(collection)).find((entry) => entry.id === id);

    if (!col || this.isFileCollection(collection)) return listed();

    const candidates = entryCandidates(col, id);
    const probed = await Promise.all(candidates.map((entry) => found(this.readFile(entry.path))));
    const hit = candidates.find((_, index) => probed[index]);

    return hit ? { ...hit, collection } : listed();
  }

  /** What entry validation resolves references and assets against. */
  protected get contentSource(): ContentSource {
    return {
      listEntries: (collection) =>
        this.schemas[collection]?.loaderType === "source" ? null : this.listEntries(collection),
      existingMedia: (library, paths) => this.libraryOf(library).existingMedia(paths),
      loadCollections: this.options.loadCollections,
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
    assertSize(size, this.options.library);
    this.assertWritableMediaPath(path);

    return this.mediaRepoPath(path);
  }

  private assertWritableMediaPath(path: string): void {
    if (this.mediaDirectory !== this.options.media.repo.directory) return;

    const error = repoMediaWriteError(path, this.options.library.extensions);

    if (error) throw new HttpError(error, "invalid");
  }

  /**
   * Where a repository library's own writes are checked before bytes reach a backend.
   * Every backend claims a new path atomically, so no listing is needed here.
   */
  async uploadMedia(path: string, upload: MediaUpload, overwrite: boolean): Promise<void> {
    const repoPath = this.assertUploadable(path, upload.size);

    await this.invalidating(() => this.writeMedia(repoPath, upload, overwrite));
  }

  async renameMedia(from: string, to: string): Promise<void> {
    await this.updateReferences([], `Rename ${from} to ${to}`, { from, to });
  }

  async deleteMedia(path: string): Promise<void> {
    const repoPath = this.mediaRepoPath(path);

    await this.invalidating(() => this.removeFile(repoPath, `Delete ${repoPath}`));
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
    return Promise.reject(new HttpError(untrashable, "invalid"));
  }

  purgeTrash(): Promise<never> {
    return Promise.reject(new HttpError(untrashable, "invalid"));
  }

  /** Checked here, so no backend's read can reach a path a write could not. */
  async readMedia(path: string, range?: ByteRange): Promise<MediaContent> {
    return this.readRepoMedia(this.mediaRepoPath(path), range);
  }

  /** The bytes of a repository path {@link mediaRepoPath} has already checked. */
  protected abstract readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent>;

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

  /** A collection whose entries the CMS writes, which a source collection has none of. */
  private schema(collection: string): CollectionManifestEntry {
    const col = this.schemas[collection];

    if (!col) throw new Error(`Unknown collection: ${collection}`);

    if (col.loaderType === "source") {
      throw new ContentValidationError([
        diagnostic(
          `"${collection}" is a source collection, whose file is edited as a whole with getSource and saveSource.`,
        ),
      ]);
    }

    return col;
  }

  // --- Source collection helpers ---

  /** The file of a source collection, the only path its operations reach. */
  private sourcePath(collection: string): string {
    const col = this.schemas[collection];

    if (col?.loaderType !== "source" || !col.loaderFileName) {
      throw new ContentValidationError([
        diagnostic(`"${collection}" is not a source collection, whose file is edited as text.`),
      ]);
    }

    return col.loaderFileName;
  }

  async getSource(collection: string): Promise<SourceContent> {
    const path = this.sourcePath(collection);
    const file = await found(this.readFile(path));

    return { path, content: file?.content ?? "", ...(file?.version && { version: file.version }) };
  }

  async saveSource(
    collection: string,
    content: string,
    expectedVersion?: string,
  ): Promise<string | undefined> {
    const path = this.sourcePath(collection);

    await assertSourceWritable(this.contentSource, collection, content);

    return this.persist(path, content, `Update ${collection}`, versioned(expectedVersion));
  }

  // --- File collection helpers ---

  protected isFileCollection(collection: string): boolean {
    return this.schemas[collection]?.loaderType === "file";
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
    // Only a file collection's file is parsed, which has a data format. A source
    // collection's file is the site's to parse, so it reads as an empty container.
    const path = this.isFileCollection(collection)
      ? this.schemas[collection]?.loaderFileName
      : null;
    const format = (path && dataFormatOf(path)) || "json";
    const empty: FileCollection = {
      path: path ?? "",
      format,
      entries: new Map(),
      layout: "object",
    };

    if (!path) return empty;

    const file = await found(this.readFile(path));

    return file
      ? { path, format, version: file.version, ...parseMultiEntryFile(file.content, format) }
      : empty;
  }

  /**
   * How a file collection stores its entries, which decides whether they can be
   * reordered, and the version a reorder has to be based on.
   */
  async getFileLayout(collection: string): Promise<FileCollectionInfo> {
    const { layout, version } = await this.readFileCollection(collection);

    return { layout, ...(version && { version }) };
  }

  private async listFileCollectionEntries(collection: string): Promise<StoredEntryMeta[]> {
    const { entries, format, path, version } = await this.readFileCollection(collection);

    return entries
      .entries()
      .map(([id, data]) => ({
        id,
        collection,
        format,
        path,
        title: entryTitle(data, this.schemas[collection] ?? {}),
        ...(version && { blob: version }),
      }))
      .toArray();
  }
}

export interface DraftComparison {
  base: string;
  changes: FileChange[];
  /** Some providers include this in the comparison itself. */
  behind?: boolean;
}

/** `reviewed` is the commit a review names, see {@link BranchedStorage.reviewedSha}. */
export type RemoteDraft = DraftComparison & { head: BranchHead; reviewed: string };

/** One draft per editor. All reads within a request share its immutable revision. */
export abstract class BranchedStorage extends StorageBase {
  private head?: Promise<BranchHead | undefined>;
  private draft?: Promise<RemoteDraft | null>;
  private readonly builds: BuildMode;
  private readonly deploymentChecks: readonly string[];
  protected readonly branch: string;

  constructor(options: StorageOptions, { builds, deploymentChecks }: BranchOptions) {
    super(options);
    this.builds = builds;
    this.deploymentChecks = deploymentChecks;
    this.branch = `cms/${options.login}`;
  }

  /** A commit message for the draft branch, which on-demand builds mark for hosts and CI to skip. */
  protected draftMessage(message: string): string {
    return this.builds === "on-demand" ? `${SKIP_BUILD} ${message}` : message;
  }

  protected abstract get defaultBranch(): string;
  /** Squash-merges the draft through a change request pinned to `revision`, then deletes the branch. */
  protected abstract mergeIntoDefault(revision: Revision): Promise<void>;
  protected abstract deleteBranch(): Promise<void>;
  protected abstract doUpdate(message: string): Promise<void>;
  protected abstract compareDraft(ref: string, verify: boolean): Promise<DraftComparison>;
  protected abstract changeFile(path: string, ref: string): Promise<ReviewFile>;
  protected abstract readHead(branch: string): Promise<BranchHead>;
  protected abstract readChecks(revision: string, branch: string): Promise<CommitCheck[]>;

  // --- Repository listings ---

  /** The blob hash of `path` in a listing this request already made, so it is not asked for again. */
  protected async listedVersion(path: string): Promise<string | undefined> {
    const listings = await Promise.allSettled(this.trees.values());

    return listings
      .flatMap((listing) => (listing.status === "fulfilled" ? listing.value : []))
      .find((file) => file.path === path)?.version;
  }

  /**
   * The listings this request made, keyed by ref, depth and path. Every
   * collection and the media library walk their own roots, so a reference scan
   * would otherwise list the same subtree once per collection.
   */
  private readonly trees = new Map<string, Promise<TreeFile[]>>();

  /** Every blob below `path` on `ref`, or only those directly in it, none where there is no such directory. */
  protected abstract walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]>;

  protected async listTree(path: string, recursive = true): Promise<TreeFile[]> {
    const ref = await this.readRef();

    return memoized(this.trees, `${ref}:${recursive}:${path}`, () =>
      this.walkTree(path, ref, recursive),
    );
  }

  /**
   * Only the roots a collection reads from, filtered from the listing of the
   * directory they lie in, or a literal pattern's file from its directory's own blobs.
   */
  protected async globPaths(col: CollectionManifestEntry): Promise<TreeFile[]> {
    const trees = await Promise.all(
      globRoots(col).map(async ({ path }) => {
        const outer = foldedRoots(this.schemas).find((root) => isWithinDir(path, root));

        if (outer === undefined) return this.listTree(projectPath(dirname(path)), false);

        const files = await this.listTree(outer);

        return outer === path ? files : files.filter((file) => isWithinDir(file.path, path));
      }),
    );

    return trees.flat();
  }

  protected override invalidate(): void {
    super.invalidate();
    this.trees.clear();
    this.head = undefined;
    this.draft = undefined;
  }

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
  private lfsClient?: LfsClient;

  private async isLfsTracked(path: string): Promise<boolean> {
    const tracked = await memoized(this.attributes, ".gitattributes", async () =>
      lfsMatcher((await found(this.fetchFileContent(".gitattributes")))?.content ?? ""),
    );

    return tracked?.(path) ?? false;
  }

  protected override async assertMediaMove(from: string, to: string): Promise<void> {
    const [source, target] = await Promise.all([this.isLfsTracked(from), this.isLfsTracked(to)]);

    if (source !== target) {
      throw new HttpError(
        "This file cannot be moved to that folder or type. Upload a separate copy there.",
        "invalid",
      );
    }
  }

  /**
   * The git host's own LFS server, whatever `.lfsconfig` names: a server a
   * repository file names is one anybody who can push gets to point the CMS at.
   */
  private lfs(): LfsClient {
    return (this.lfsClient ??= new LfsClient(this.lfsRemote));
  }

  /** The object `content` points to, from the git host's LFS server, or null where it is no pointer. */
  protected async servePointer(
    content: string,
    version: string,
    range?: ByteRange,
  ): Promise<MediaContent | null> {
    const pointer = parsePointer(content);

    return pointer && { ...(await this.lfs().serve(pointer, range)), version };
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

      throw new HttpError(
        `"${repoPath}" is stored with Git LFS, which needs its SHA-256.`,
        "invalid",
      );
    }

    const object = { oid: sha256, size };

    await this.lfs().upload(object, body);
    await this.commitMedia(repoPath, new TextEncoder().encode(formatPointer(object)), overwrite);
  }

  /** The draft branch's head, read once per request. The branch exists exactly while there is a draft. */
  private draftHead(): Promise<BranchHead | undefined> {
    return (this.head ??= found(this.readHead(this.branch)));
  }

  private async readDraft(verify = false): Promise<RemoteDraft | null> {
    const head = verify ? await found(this.readHead(this.branch)) : await this.draftHead();

    if (!head) return null;

    if (!head.sha) throw incompleteComparison();

    const [reviewed, comparison] = await Promise.all([
      this.reviewedSha(head),
      this.compareDraft(head.sha, verify),
    ]);

    return { head, reviewed, ...comparison };
  }

  /**
   * The commit a review names. A build commit changes nothing, so it stands for
   * the commit below it, and starting a build keeps the review.
   */
  private async reviewedSha(head: BranchHead): Promise<string> {
    return head.message === BUILD_MESSAGE && head.parent && (await head.isEmpty())
      ? head.parent
      : head.sha;
  }

  /**
   * Why the provider declined to merge the draft, by the state it reports for the
   * change request. GitHub's `blocked` covers missing approvals and required
   * checks alike, so the checks of the revision tell them apart.
   */
  protected async mergeRefusal(
    error: unknown,
    state: string | undefined,
    revision: Revision,
  ): Promise<unknown> {
    const status = getErrorStatus(error);

    if (status === 409) return changedAfterReview();

    // An outage or a lapsed session is no refusal.
    if (status === undefined || status === 401 || status === 429 || status >= 500) return error;

    const code =
      state === "blocked"
        ? await this.blockedBy(revision)
        : ((state ? MERGE_STATES[state] : undefined) ?? "blocked");

    if (code === "mergeConflict") return new MergeConflictError();

    // Only the site owner can act on it, and the server log is where they look.
    if (code === "blocked")
      console.warn("[astronaut-cms] Publishing was declined:", errorMessage(error));

    return new HttpError(REFUSALS[code], code, { cause: error });
  }

  private async blockedBy({
    sha,
    date,
  }: Revision): Promise<"pending" | "awaitingApproval" | "blocked"> {
    const checks = await this.readChecks(sha, this.branch);

    // A fresh commit may not have been reported on yet.
    if (
      checks.some(({ state }) => state === "pending") ||
      (!checks.length && Date.now() - date < UNREPORTED_WINDOW)
    ) {
      return "pending";
    }

    return checks.some(({ state }) => state === "failure") ? "blocked" : "awaitingApproval";
  }

  private currentDraft() {
    return (this.draft ??= this.readDraft());
  }

  // The head's commit rather than the branch name, so every read of one request sees one revision.
  protected async readRef(): Promise<string> {
    if (this.options.published) return this.defaultBranch;

    return (await this.draftHead())?.sha ?? this.defaultBranch;
  }

  /** The commit the next draft commit builds on, none where the draft starts from the default branch. */
  protected async writeHead(): Promise<string | undefined> {
    return (await this.draftHead())?.sha;
  }

  private async isBehind(draft: RemoteDraft): Promise<boolean> {
    return draft.behind ?? draft.base !== (await this.readHead(this.defaultBranch)).sha;
  }

  async update(): Promise<void> {
    const draft = await this.currentDraft();

    if (!draft || !(await this.isBehind(draft))) return;

    const message = this.draftMessage(`Merge ${this.defaultBranch} into ${this.branch}`);

    await this.invalidating(() => this.doUpdate(message));
  }

  async getChanges(): Promise<Draft> {
    const draft = await this.currentDraft();

    if (!draft?.changes.length) return { changes: [], digest: "", behind: false };

    return {
      changes: draft.changes,
      digest: await changesetDigest(draft.changes, draft.reviewed, draft.base),
      revision: draft.head.sha,
      branch: this.branch,
      behind: await this.isBehind(draft),
    };
  }

  /** Recheck the provider before a write, even if this request already read the draft. */
  private async reviewedDraft(digest: string, write: boolean): Promise<RemoteDraft> {
    const draft = await (write ? this.readDraft(true) : this.currentDraft());

    if (
      !draft?.changes.length ||
      digest !== (await changesetDigest(draft.changes, draft.reviewed, draft.base))
    ) {
      throw changedAfterReview();
    }

    return draft;
  }

  async publish(digest: string): Promise<void> {
    const { head } = await this.reviewedDraft(digest, true);

    // Required checks of a change request never run on a head marked to skip builds.
    const revision = isMarked(head)
      ? { sha: await head.commitEmpty(BUILD_MESSAGE), date: Date.now() }
      : head;

    await this.invalidating(() => this.mergeIntoDefault(revision));
  }

  async discard(digest: string): Promise<void> {
    await this.reviewedDraft(digest, true);
    await this.invalidating(() => this.deleteBranch());
  }

  async getChangeDetail(path: string, digest: string): Promise<ChangeDetail> {
    const { head, base, changes } = await this.reviewedDraft(digest, false);
    const change = changes.find((file) => file.path === path);

    if (!change)
      throw new HttpError("This file is outside the changes being reviewed.", "notFound");

    const [before, after] = await Promise.all([
      change.kind === "added" ? undefined : this.changeFile(change.previousPath ?? path, base),
      change.kind === "deleted" ? undefined : this.changeFile(path, head.sha),
    ]);

    return { before, after };
  }

  private async deployment(branch: string, head: BranchHead): Promise<Deployment> {
    const checks = await this.readChecks(head.sha, branch);
    const onRequest = branch === this.branch && isMarked(head);

    return {
      ...deploymentOf({ onRequest, date: head.date }, checks, this.deploymentChecks),
      revision: head.sha,
    };
  }

  async getDeployment(target: DeploymentTarget): Promise<Deployment | null> {
    const branch = target === "preview" ? this.branch : this.defaultBranch;
    const head = await found(this.readHead(branch));

    return head ? this.deployment(branch, head) : null;
  }

  async buildBranch(retry = false): Promise<void> {
    const head = await found(this.readHead(this.branch));

    if (!head) return;

    if (retry) {
      const { state } = await this.deployment(this.branch, head);

      if (state !== "failure" && state !== "unknown") return;
    } else if (!isMarked(head)) return;

    await head.commitEmpty(BUILD_MESSAGE);
  }
}
