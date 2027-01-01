import { DRAFT_PREFIX, GIT_SHA, draftBranch } from "@/shared/repo";
import { draftSource, PUBLISHED } from "@/shared/references";
import { dirname, join } from "pathe";
import { rebased, rewriteEntry } from "@/server/rewrite";
import { contentDate, libraryPathError, repoMediaWriteError } from "@/shared/validation";
import type {
  Draft,
  MediaBackend,
  MediaContent,
  MediaUpload,
  BuildMode,
  EntryEdit,
  StoredEntryMeta,
} from "@/server/storage/types";
import {
  found,
  getErrorStatus,
  MergeConflictError,
  StaleWriteError,
  changedSinceScan,
  claimed,
  versioned,
  type Precondition,
  type VersionedContent,
} from "@/server/storage/types";
import type {
  CollectionManifest,
  CollectionManifestEntry,
  DataFormat,
  EntryMeta,
  EntryContent,
  SaveEntryRequest,
  MediaFile,
  ChangeDetail,
  ReviewFile,
  FileChange,
  CommitCheck,
  Deployment,
  DeploymentTarget,
  SourceContent,
} from "@/shared/types";
import {
  changedPaths,
  dataFormatOf,
  duplicateIdProblems,
  entryCandidates,
  entryFilePath,
  entryTitle,
  globEntry,
  globRoots,
  type EntryFormat,
} from "@/shared/types";
import { memoized, weakMemo } from "@/shared/memo";
import { BoundedCache } from "@/shared/coalesce";
import { errorCode } from "@/shared/errors";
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
import { isLibraryFile, type ClientMediaConfig, type MediaLibraryId } from "@/shared/media";
import { isRecord, type ComponentSchemaMap, type FieldSchema } from "@/shared/field-schema";
import { activeVariant } from "@/shared/field-to-zod";
import { isWithinDir, projectPath, stripMediaPrefix } from "@/shared/paths";
import { HttpError, parsable } from "@/server/errors";
import { peek } from "@/server/parallel";
import { DETAIL_BATCH } from "@/shared/operations";
import { commitMessage, markPreReviewed, type Touched } from "@/server/storage/authorship";
import { chunked, inParallel } from "@/shared/parallel";
import { errorMessage } from "@/shared/errors";
import type { ByteRange } from "@/shared/http";
import { ContentValidationError, diagnostic } from "@/shared/diagnostics";
import { assertLibraryPath, assertSize, mediaStream } from "@/server/library-path";
import {
  formatPointer,
  LfsClient,
  lfsMatcher,
  MAX_POINTER_SIZE,
  pointerIn,
  type LfsRemote,
} from "@/server/lfs";
import { Base64Content } from "@/server/storage/api";
import { changesetDigest, sha256Stream } from "@/server/digest";

// The marker ends the subject, which has to start with its Conventional Commit type.
// Hosts and CI read it anywhere in the message, though Cloudflare Pages documents it as a prefix.
const SKIP_BUILD = "[skip ci]";

/** Leads every subject as a Conventional Commit, of a type that release tools derive no version from. */
const COMMIT_PREFIX = "chore(cms): ";

/** The message of the empty commit that starts a build of the draft branch. */
const BUILD_MESSAGE = `${COMMIT_PREFIX}build preview`;

/** The change request a publication goes through, and its squashed commit. */
export const PUBLISH_TITLE = `${COMMIT_PREFIX}publish changes`;

/** A host reports a new head within seconds, so one unreported for longer has none building it. */
const UNREPORTED_WINDOW = 5 * 60_000;

export interface Commit {
  sha: string;
  message: string;
  /** When the commit was made, in milliseconds since the epoch. */
  date: number;
}

/** The heads of the draft and the default branch, none where there is no such branch. */
export interface Heads<Head> {
  draft: Head | null;
  base: Head | null;
}

/** A commit the draft is merged at, dated to tell whether checks could have reported on it yet. */
export type Revision = Pick<Commit, "sha" | "date">;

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

/** Restores the dates lost in the JSON API, YAML and TOML writing as strings only what is no date. */
function restoreDates(
  value: unknown,
  previous: unknown,
  schema: FieldSchema | null | undefined,
): unknown {
  const field = schema?.type === "union" ? activeVariant(schema, value) : (schema ?? undefined);
  const restore = (item: unknown, old: unknown, key: string | number): unknown =>
    restoreDates(item, old, childSchema(field, key));

  // A date in another spelling stays as written, since `Date` reads it in the time zone of the build.
  if (typeof value === "string" && (previous instanceof Date || field?.type === "date"))
    return contentDate(value, field?.type !== "date") ?? value;

  if (Array.isArray(value)) {
    const old = Array.isArray(previous) ? previous : [];

    return value.map((item, index) => restore(item, old[index], index));
  }

  if (isRecord(value)) {
    const old = isRecord(previous) ? previous : {};

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, restore(item, old[key], key)]),
    );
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
  if (format === "json") return data;

  const restored = restoreDates(data, previous(), schema);

  return isRecord(restored) ? restored : data;
}

/** Decoded strictly, so a file that is not UTF-8 is refused rather than corrupted by a save. */
export function decodeText(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ContentValidationError([
      diagnostic(`"${path}" is not UTF-8 text, so the CMS cannot edit it.`),
    ]);
  }
}

export const fromBase64 = (content: string, path: string): string =>
  decodeText(Uint8Array.fromBase64(content), path);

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

/** Whether a merge was refused for what a build of the head could satisfy. */
const isHeldForChecks = (error: unknown): boolean =>
  error instanceof HttpError &&
  (error.code === "pending" || error.code === "blocked" || error.code === "awaitingApproval");

/** What a declined change request's state means for the editor, by `mergeable_state` and `detailed_merge_status`. The rest is the site owner's rule. */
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

/** Merge states that hold the change request back for its checks, which tell a slow check from a failed one. */
const CHECKED_STATES = new Set(["blocked", "ci_must_pass", "status_checks_must_pass"]);

// What object ids name never changes, so these are shared across requests.
const comparisons = new BoundedCache<ReviewedComparison>(32);
const publications = new BoundedCache<boolean>(32);
const lfsMatchers = new BoundedCache<((path: string) => boolean) | null>(16);

/** One blob of a repository tree, reduced to what a listing needs. */
export interface TreeFile {
  path: string;
  size?: number;
  /** The blob hash, which names the contents and so can address them. */
  version?: string;
}

/** What one commit does to one path: writes `content`, or moves the file at `from` there, rewritten where both are given. `version` is what it has to be at. */
export interface FileWrite {
  path: string;
  content?: string;
  from?: string;
  version?: string;
}

/** A blob as a batched query reports it, `size` counting its bytes. */
export interface BatchedBlob extends Pick<VersionedContent, "version"> {
  path: string;
  text?: string | null;
  size?: number;
}

/** A file collection's container rewritten by `mutate`, at `version` where one is named. */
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

/** What a content write requires and takes over. */
export interface CommitOptions {
  /** What the write requires of the path as it is claimed, which a backend that cannot enforce ignores. */
  precondition?: Precondition;
  /** The file the content was copied from. */
  copyOf?: string;
}

/** Everything a backend needs that is not the provider credential itself. */
export interface StorageOptions {
  loadCollections: ContentSource["loadCollections"];
  collections: CollectionManifest;
  /** Both libraries, which decide how an entry spells an asset. */
  media: ClientMediaConfig;
  components: ComponentSchemaMap;
  /** The signed-in editor, which is what the draft branch is named after. */
  login: string;
  /** Reads what is published rather than the working tree, which local storage does not tell by a `revision`. Never written. */
  published?: boolean;
  /** Whether the request writes for an agent, which a Git backend records in its commits. */
  byAgent?: boolean;
  /** The commit a Git backend reads at rather than the branch's head, a listing's further batches naming it. Never written. */
  revision?: string;
}

/** How a Git backend's draft branch is published and built. */
export interface BranchOptions {
  builds: BuildMode;
  /** The names of the checks that report a deployment, only they can confirm one. */
  deploymentChecks: readonly string[];
}

/** The directories glob collections are listed from, nested ones folded in, so a shared subtree is listed once. */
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
const isMarked = (head: Pick<Commit, "message">): boolean => head.message.includes(SKIP_BUILD);

/** The checks of a head as one state: failed when any failed, building while any runs. Without a report, it is queued for a window. */
export function deploymentOf(
  head: { date: number },
  checks: readonly CommitCheck[],
  names: readonly string[],
  now = Date.now(),
): Deployment {
  const relevant = checks.filter((check) => names.includes(check.name));
  const failed = relevant.find((check) => check.state === "failure");

  if (failed) return { state: "failure", url: failed.url && buildLogUrl(failed.url) };

  if (relevant.some((check) => check.state === "pending")) return { state: "pending" };

  if (relevant.length) return { state: "success" };

  return { state: now - head.date < UNREPORTED_WINDOW ? "queued" : "unknown" };
}

function buildLogUrl(value: string): string | undefined {
  const url = URL.parse(value);

  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : undefined;
}

/** Source text is bounded so an unusually large change cannot stall the review. */
export const MAX_REVIEW_BYTES = 1024 * 1024;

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

  // The `ftyp` box of an AVIF image or image sequence, past its length.
  if (startsWith([102, 116, 121, 112, 97, 118, 105], 4) && (bytes[11] === 102 || bytes[11] === 115))
    return "image/avif";

  return undefined;
}

export function reviewFile(bytes: Uint8Array, url?: string): ReviewFile {
  const mime = bytes.length <= MAX_REVIEW_BYTES ? rasterMime(bytes) : undefined;

  return {
    text: mime ? undefined : reviewText(bytes),
    image: mime ? `data:${mime};base64,${bytes.toBase64()}` : undefined,
    size: bytes.length,
    url,
  };
}

/** The change of a reviewed changeset at `path`, which names no file outside it. */
export function changeAt(changes: readonly FileChange[], path: string): FileChange {
  const change = changes.find((file) => file.path === path);

  if (!change) throw new HttpError("This file is outside the changes being reviewed.", "notFound");

  return change;
}

/** One file of a changeset on both sides, `readBefore` given its name back then. */
export async function changeDetail(
  changes: readonly FileChange[],
  path: string,
  readBefore: (source: string) => Promise<ReviewFile>,
  readAfter: (change: FileChange) => Promise<ReviewFile>,
): Promise<ChangeDetail> {
  const change = changeAt(changes, path);
  const [before, after] = await Promise.all([
    change.kind === "added" ? undefined : readBefore(change.previousPath ?? path),
    change.kind === "deleted" ? undefined : readAfter(change),
  ]);

  return { before, after };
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
 * A Git storage backend is also the repository media library, committed to the same draft branch as content.
 * One instance serves one request, and only what object ids name is cached beyond it.
 */
export abstract class StorageBase implements MediaBackend {
  protected readonly options: StorageOptions;
  protected readonly schemas: CollectionManifest;
  protected readonly mediaDirectory: string;
  protected readonly library: ClientMediaConfig["repo"];
  private libraryOf: (library: MediaLibraryId) => MediaSource = () => this;

  /** The container file of each file collection, read at most once per request. */
  private readonly containers = new Map<string, Promise<FileCollection>>();
  /** Each collection's listing, made at most once between writes. */
  private readonly listings = new Map<string, Promise<StoredEntryMeta[]>>();
  /** Each file this request read, a batched one maybe without its version, so no file is fetched twice for the same answer. */
  protected readonly reads = new Map<string, Promise<VersionedContent>>();

  constructor(options: StorageOptions) {
    this.options = options;
    this.schemas = options.collections;
    this.library = options.media.repo;
    this.mediaDirectory = this.library.directory;
  }

  /** A commit message for the draft recording who wrote `touched`. */
  protected draftMessage(message: string, touched: readonly Touched[]): string {
    const assistant = this.options.byAgent ?? false;

    return commitMessage(`${COMMIT_PREFIX}${message}`, { assistant, touched: [...touched] });
  }

  /** Only the listings are needed, so this never grants writes to a library it does not own. */
  useMediaLibraries(libraryOf: (library: MediaLibraryId) => MediaSource): void {
    this.libraryOf = libraryOf;
  }

  /** Names the content the reads see, which changes with every write, empty where nothing does. */
  revision(): Promise<string> {
    return Promise.resolve("");
  }

  /** The revision every write has to build on, where the operation relies on a scan of it. */
  protected scanned?: string;

  /** Ties the writes to `revision`, which a scan read, refusing them where the content moved on. */
  async buildOn(revision: string | undefined): Promise<void> {
    if ((await this.revision()) !== revision) throw changedSinceScan();

    this.scanned = revision;
  }

  /** The commit the reads see, for later ones to name, undefined for a storage of a single state. */
  pinned(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  listEntries(collection: string): Promise<StoredEntryMeta[]> {
    return memoized(this.listings, collection, async () => {
      const col = this.schemas[collection];

      // Only the site's parser knows the entries of a source collection.
      if (!col || col.loaderType === "source") return [];

      if (this.isFileCollection(collection)) return this.listFileCollectionEntries(collection);

      const entries = Iterator.from(await this.globPaths(col))
        .flatMap((file) => {
          const entry = globEntry(col, file.path);

          return entry
            ? [{ ...entry, collection, ...(file.version && { blob: file.version }) }]
            : [];
        })
        .toArray();
      const [ambiguous] = duplicateIdProblems(collection, entries);

      if (ambiguous) throw new HttpError(ambiguous, "invalid");

      return entries;
    });
  }

  /** Repository paths at or below a glob collection's `globRoots`, of which the listing keeps the files its loader loads. */
  protected abstract globPaths(col: CollectionManifestEntry): Promise<Iterable<TreeFile>>;
  abstract listMedia(): Promise<MediaFile[]>;

  /** The revision of the published content and of every other editor's draft, by their source in a scan. */
  abstract liveRevisions(): Promise<Record<string, string>>;

  /** All three take repository paths and persist a write already checked against the library's limits. */
  protected abstract writeMedia(
    repoPath: string,
    upload: MediaUpload,
    overwrite: boolean,
  ): Promise<void>;
  /** Writes every one of `writes` in one atomic commit, refusing it whole where a version or a move destination fails. */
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
    options?: CommitOptions,
  ): Promise<string> {
    return this.invalidating(() => this.commitFile(path, content, message, options));
  }

  /** Drops the files and listings this request read, which a write has made stale. */
  protected invalidate(): void {
    this.containers.clear();
    this.listings.clear();
    this.reads.clear();
  }

  /** A repository file, fetched at most once between writes. Unless `versioned`, a batched read without a version answers too. */
  protected async readFile(path: string, versioned = true): Promise<VersionedContent> {
    const cached = versioned ? this.reads.get(path) : undefined;

    // A batch that named no version does not answer this, unless another caller fetched the file since.
    if (cached && (await cached).version === undefined && this.reads.get(path) === cached) {
      this.reads.delete(path);
    }

    return memoized(this.reads, path, () => this.fetchFileContent(path));
  }

  /** Reads ahead in batches, so the reads after it cost no request each. */
  protected async prefetch(paths: readonly string[], versioned = false): Promise<void> {
    const pending = await Promise.all(
      paths.map(async (path) => {
        const cached = this.reads.get(path);

        // A read without a version does not answer a versioned one.
        return !cached || (versioned && (await found(cached))?.version === undefined) ? [path] : [];
      }),
    );
    const unread = pending.flat();
    const batches = await inParallel(chunked(unread, DETAIL_BATCH), (batch) =>
      this.readBatch(batch, versioned),
    );

    for (const { path, text, size, version } of batches.flat()) {
      // A truncated or transcoded text differs from its blob in length, and is left to a single read.
      if (text == null || new TextEncoder().encode(text).length !== size) continue;

      // A byte order mark is dropped, as decoding a file's bytes drops it.
      const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

      this.reads.set(path, Promise.resolve({ content, version }));
    }
  }

  /** One request for the blobs at `paths`, none from a backend without batches. */
  protected readBatch(_paths: readonly string[], _versioned: boolean): Promise<BatchedBlob[]> {
    return Promise.resolve([]);
  }

  /** The two file primitives every content write comes down to. */
  protected abstract commitFile(
    path: string,
    content: string,
    message: string,
    options?: CommitOptions,
  ): Promise<string>;
  protected abstract removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void>;

  /** Publishes the changeset `digest` names, and nothing written after the editor reviewed it. */
  abstract publish(digest: string): Promise<void>;
  abstract update(): Promise<void>;
  /** Takes back the change at `path`, or without one the whole changeset `digest` names. */
  abstract discard(digest: string, path?: string): Promise<void>;
  /** Where the deployment of the target's branch stands, null without that branch. */
  abstract getDeployment(target: DeploymentTarget): Promise<Deployment | null>;
  /** Starts a build of an unbuilt draft or retries a failed or unreported build. */
  abstract buildBranch(retry?: boolean): Promise<void>;
  /** Everything pending since the last publish, as one reviewable unit. */
  abstract getChanges(): Promise<Draft>;
  abstract getChangeDetail(path: string, digest: string): Promise<ChangeDetail>;

  /**
   * The single funnel for content writes, where content validity is enforced so an invalid entry never reaches storage.
   * Answers with the entry's new version.
   */
  async saveEntry(
    collection: string,
    id: string,
    data: SaveEntryRequest,
    origin?: EntryContent,
  ): Promise<string> {
    const col = this.schema(collection);
    const isNew = data.expectedVersion === null;
    // An existing entry keeps its file, whose name astro may have slugged into
    // the id, so a new one also has to be absent from the listing.
    const container = this.isFileCollection(collection)
      ? await this.readFileCollection(collection)
      : undefined;
    const stored = container ? undefined : await this.storedEntry(collection, id);
    const replace = stored && !isNew;
    const format = container?.format ?? data.format;

    if (replace && stored.format !== format) {
      throw new ContentValidationError([
        diagnostic(`The entry is stored as ${stored.format}, which a save cannot change.`),
      ]);
    }

    const path = container?.path || (replace ? stored.path : entryFilePath(col, id, format));

    if (isNew && (container?.entries.has(id) || (stored && stored.path !== path))) {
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

    const message = `update ${collection}/${id}`;

    return this.persist(path, content, message, {
      // A new entry of a file collection claims the container's version, since that may exist already.
      precondition: claimed(data.expectedVersion ?? container?.version),
      copyOf: container ? undefined : origin?.path,
    });
  }

  /** Takes the {@link VersionedContent} version its caller read, so a write cannot discard one that landed in between. Null means whatever is there. */
  async deleteEntry(collection: string, id: string, expectedVersion: string | null): Promise<void> {
    const message = `delete ${collection}/${id}`;

    assertEntryOptional(this.schema(collection), id);

    if (this.isFileCollection(collection)) {
      const file = await this.readFileCollection(collection);

      if (!file.entries.has(id)) throw entryNotFound(collection, id);

      const content = editFileCollection(file, (entries) => {
        entries.delete(id);
      });

      await this.persist(file.path, content, message, {
        // The other entries are written back too, so they have to be as they were read.
        precondition: versioned(expectedVersion ?? file.version),
      });

      return;
    }

    const stored = await this.storedEntry(collection, id);

    if (!stored) throw entryNotFound(collection, id);

    await this.invalidating(() =>
      this.removeFile(stored.path, message, expectedVersion ?? undefined),
    );
  }

  /** Only a file collection sorted by file order has an order to change, any other order being the site's. */
  async reorderEntries(collection: string, ids: string[], expectedVersion: string): Promise<void> {
    if (!this.isFileCollection(collection) || this.schemas[collection]?.sort.by !== "file") {
      throw new Error(`Collection is not sorted by file order: ${collection}`);
    }

    const file = await this.readFileCollection(collection);
    const order = new Set(ids)
      .union(file.entries)
      .values()
      .filter((id) => file.entries.has(id))
      .toArray();
    // A TOML table reads back as an object, which lists integer-like keys first.
    const stored = Object.keys(Object.fromEntries(order.map((id) => [id, null])));

    if (file.format === "toml" && order.some((id, index) => stored[index] !== id)) {
      throw new ContentValidationError([
        diagnostic(
          "TOML lists number-like ids first and in ascending order, so it cannot hold this order.",
        ),
      ]);
    }

    const content = editFileCollection(
      file,
      (entries) => new Map(order.map((id) => [id, entries.get(id)!])),
    );

    await this.persist(file.path, content, `reorder ${collection}`, {
      precondition: { version: expectedVersion },
    });
  }

  async getEntry(collection: string, id: string): Promise<EntryContent> {
    const stored = await this.storedEntry(collection, id);

    if (!stored) throw entryNotFound(collection, id);

    return this.readEntry(stored);
  }

  /** The texts of files listings reported, read in bulk where the backend can, undefined for a missing one. */
  async readTexts(paths: readonly string[]): Promise<(string | undefined)[]> {
    await this.prefetch(paths);

    return inParallel(paths, async (path) => (await found(this.readFile(path, false)))?.content);
  }

  /**
   * The entries a listing reported, read in bulk where the backend can, undefined for one that does not parse.
   * `versioned` for entries to be written, which a bulk read may not name a version of.
   */
  async readEntries(
    metas: readonly EntryMeta[],
    versioned = false,
  ): Promise<(EntryContent | undefined)[]> {
    await this.prefetch(
      metas.flatMap(({ collection, path }) => (this.isFileCollection(collection) ? [] : [path])),
      versioned,
    );

    return inParallel(metas, (meta) => parsable(this.readEntry(meta, versioned)));
  }

  private async readEntry(meta: EntryMeta, versioned = true): Promise<EntryContent> {
    const { collection, id, path, format } = meta;

    if (this.isFileCollection(collection)) {
      const { entries, version } = await this.readFileCollection(collection);
      const data = entries.get(id);

      if (!data) throw entryNotFound(collection, id);

      return { id, path, data, body: "", format, ...(version && { version }) };
    }

    const { content, version } = await this.readFile(path, versioned);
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

    await this.saveEntry(
      collection,
      targetId,
      { data, body, format, expectedVersion: null },
      entry,
    );
  }

  /**
   * A glob entry's file moves atomically. A file collection rewrites its one container, keeping the entry's position.
   * `edits`, the entries referencing it, are written in the same commit.
   */
  async renameEntry(
    collection: string,
    oldId: string,
    newId: string,
    expectedVersion: string | null,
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

    const message = `rename ${collection}/${oldId} to ${newId}`;

    if (inContainer) {
      await this.commitEdits(edits, message, {
        container: {
          collection,
          version: expectedVersion ?? undefined,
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
      move: { path: target, from: entry.path, version: expectedVersion ?? undefined },
    });
  }

  /**
   * Writes `edits` in one commit. Where the renamed file is in the repository
   * library, `media` names it, and it moves in that commit too.
   */
  async updateReferences(
    edits: readonly EntryEdit[],
    message: string,
    media?: { from: string; to: string },
  ): Promise<void> {
    const from = media && this.mediaRepoPath(media.from);
    const to = media && this.mediaRepoPath(media.to);
    const move = from && to && from !== to ? { path: to, from } : undefined;

    if (media && move) {
      this.assertWritableMediaPath(media.to, media.from);
      await this.assertMediaMove(move.from, move.path);
    }

    await this.commitEdits(edits, message, { move });
  }

  /** Refuses a move of a repository media file that the backend cannot make. */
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

    const files = edits.filter((edit) => !this.isFileCollection(edit.collection));
    const writes: FileWrite[] = await Promise.all([
      ...files.map(async (edit) => {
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

  /** The entry as stored, or undefined. A glob entry's id-spelled paths are looked up first, so only a miss parses the listing. */
  private async storedEntry(collection: string, id: string): Promise<EntryMeta | undefined> {
    const col = this.schemas[collection];
    const listed = async () =>
      (await this.listEntries(collection)).find((entry) => entry.id === id);

    if (!col || this.isFileCollection(collection)) return listed();

    // Read off the listing of the roots, which is one request at most for every candidate.
    const paths = new Set(Array.from(await this.globPaths(col), (file) => file.path));
    const hit = entryCandidates(col, id).find((entry) => paths.has(entry.path));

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
    assertLibraryPath(path, this.library.extensions);

    return join(this.mediaDirectory, path);
  }

  private assertWritableMediaPath(path: string, from?: string): void {
    const error = repoMediaWriteError(path, this.library.extensions, from);

    if (error) throw new HttpError(error, "invalid");
  }

  /** Where a repository library's writes are checked before bytes reach a backend, every backend claiming a path atomically. */
  async uploadMedia(path: string, upload: MediaUpload, overwrite: boolean): Promise<void> {
    // Checked before any of the bytes are read.
    assertSize(upload.size, this.library);
    this.assertWritableMediaPath(path);

    const repoPath = this.mediaRepoPath(path);

    await this.invalidating(() => this.writeMedia(repoPath, upload, overwrite));
  }

  async renameMedia(from: string, to: string): Promise<void> {
    await this.updateReferences([], `rename ${from} to ${to}`, { from, to });
  }

  async deleteMedia(path: string): Promise<void> {
    const repoPath = this.mediaRepoPath(path);

    await this.invalidating(() => this.removeFile(repoPath, `delete ${repoPath}`));
  }

  /** Checked here, so no backend's read can reach a path a write could not. */
  async readMedia(path: string, range?: ByteRange): Promise<MediaContent> {
    return this.readRepoMedia(this.mediaRepoPath(path), range);
  }

  /** The bytes of a repository path {@link mediaRepoPath} has already checked. */
  protected abstract readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent>;

  async existingMedia(paths: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(paths);

    return new Set(
      (await this.listMedia()).map(({ path }) => path).filter((path) => wanted.has(path)),
    );
  }

  /** Lowers repository paths into library files, dropping strays, from the backend's own listing shape so discarded paths cost nothing. */
  protected mediaFiles(
    files: Iterable<{ path: string; size?: number; version?: string }>,
  ): MediaFile[] {
    return Iterator.from(files)
      .flatMap((file) => {
        const path = stripMediaPrefix(file.path, this.mediaDirectory);

        return path != null && isLibraryFile(path, this.library.extensions)
          ? [{ path, size: file.size, ...(file.version && { version: file.version }) }]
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

  /** The file of a source collection as text, empty where it does not exist yet. */
  async getSource(collection: string): Promise<SourceContent> {
    const path = this.sourcePath(collection);
    const file = await found(this.readFile(path));

    return { path, content: file?.content ?? "", version: file?.version ?? null };
  }

  /** Writes the whole file of a source collection, refused where it is no longer at `expectedVersion`. */
  async saveSource(
    collection: string,
    content: string,
    expectedVersion: string | null,
  ): Promise<string> {
    const path = this.sourcePath(collection);

    await assertSourceWritable(this.contentSource, collection, content);

    try {
      return await this.persist(path, content, `update ${collection}`, {
        precondition: claimed(expectedVersion),
      });
    } catch (error) {
      // A file created meanwhile is one to read again, no other path being an option.
      throw errorCode(error) === "occupied" ? new StaleWriteError(path) : error;
    }
  }

  // --- File collection helpers ---

  protected isFileCollection(collection: string): boolean {
    return this.schemas[collection]?.loaderType === "file";
  }

  /** The container file as it stands, or an empty one when it does not exist yet, parsed once per request. */
  private readFileCollection(collection: string): Promise<FileCollection> {
    return memoized(this.containers, collection, () => this.loadFileCollection(collection));
  }

  private async loadFileCollection(collection: string): Promise<FileCollection> {
    const path = this.schemas[collection]?.loaderFileName;

    if (!path || !this.isFileCollection(collection)) {
      throw new HttpError(`"${collection}" is not a file collection.`, "invalid");
    }

    const format = dataFormatOf(path) ?? "json";
    const file = await found(this.readFile(path));

    return file
      ? { path, format, version: file.version, ...parseMultiEntryFile(file.content, format) }
      : { path, format, entries: new Map(), layout: "object" };
  }

  /** How a file collection stores its entries, which decides whether a new one holds its id, and the version they share. */
  async fileState(collection: string): Promise<Pick<FileCollection, "layout" | "version">> {
    const { layout, version } = await this.readFileCollection(collection);

    return { layout, version };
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
        title: entryTitle(data, this.schemas[collection]),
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
  /** The draft's commits oldest first, missing where the provider does not list them all. Undated where a rebase rewrote them. */
  commits?: Commit[];
}

/** A comparison whose changes are flagged by what its commits record, of which only the last one hosts build is kept. */
type ReviewedComparison = Omit<DraftComparison, "commits"> & { built?: Commit };

/** `contents` is what a review names, see {@link BranchedStorage.contentsOf}. */
type RemoteDraft<Head> = ReviewedComparison & { head: Head; contents: string };

/** One draft per editor. All reads within a request share its immutable revision. */
export abstract class BranchedStorage<Head extends Commit = Commit> extends StorageBase {
  /** What this request read of the branches, each under a single key, as a failure must not outlast its caller. */
  private readonly heads = new Map<string, Promise<Heads<Head>>>();
  private readonly drafts = new Map<string, Promise<RemoteDraft<Head> | null>>();
  private readonly builds: BuildMode;
  private readonly deploymentChecks: readonly string[];
  protected readonly branch: string;

  /** Reads `path` at `ref`, or at {@link readRef} without one. */
  protected abstract override fetchFileContent(
    path: string,
    ref?: string,
  ): Promise<VersionedContent>;

  /** A Git host also commits a file's bytes, see {@link writeMedia}. */
  protected abstract override commitFile(
    path: string,
    content: string | Base64Content,
    message: string,
    options?: CommitOptions,
  ): Promise<string>;

  constructor(options: StorageOptions, { builds, deploymentChecks }: BranchOptions) {
    super(options);
    this.builds = builds;
    this.deploymentChecks = deploymentChecks;
    this.branch = draftBranch(options.login);
  }

  override revision(): Promise<string> {
    return this.readRef();
  }

  override pinned(): Promise<string> {
    return this.readRef();
  }

  async liveRevisions(): Promise<Record<string, string>> {
    const [{ sha }, branches] = await Promise.all([
      this.defaultHead(),
      this.listBranches(DRAFT_PREFIX),
    ]);
    const drafts = branches
      // The prefix again, as a provider may match it without its trailing slash.
      .filter(({ name }) => name.startsWith(DRAFT_PREFIX) && name !== this.branch)
      .map(({ name, sha }) => [draftSource(name.slice(DRAFT_PREFIX.length)), sha]);

    return { [PUBLISHED]: sha, ...Object.fromEntries(drafts) };
  }

  /** On-demand builds mark the commit for hosts and CI to skip. */
  protected override draftMessage(message: string, touched: readonly Touched[]): string {
    const subject = this.builds === "on-demand" ? `${message} ${SKIP_BUILD}` : message;

    return super.draftMessage(subject, touched);
  }

  protected abstract get defaultBranch(): string;
  /** Squash-merges the draft through a change request pinned to `revision`, then deletes the branch. */
  protected abstract mergeIntoDefault(revision: Revision): Promise<void>;
  /** Deletes the draft branch, refused by the provider with `false` where a save moved it past `head`. */
  protected abstract deleteBranch(head: Revision): Promise<boolean>;
  /** One commit on the draft putting `paths` back as they are at `ref`, removing those it lacks. */
  protected abstract restoreFiles(
    paths: readonly string[],
    ref: string,
    message: string,
  ): Promise<void>;
  protected abstract doUpdate(message: string): Promise<void>;
  /** The draft at `ref` against the default branch at `head`. */
  protected abstract compareDraft(head: string, ref: string): Promise<DraftComparison>;
  protected abstract changeFile(path: string, ref: string): Promise<ReviewFile>;
  /** The heads as they are now, in one request. */
  protected abstract readHeads(): Promise<Heads<Head>>;
  /** Names all files as they are at `head`, which a build commit leaves alone, so starting a build keeps the review. */
  protected abstract contentsOf(head: Head): Promise<string>;
  /** Commits nothing on top of the draft's `head`, so the host builds what the branch holds. */
  protected abstract commitEmpty(head: Head, message: string): Promise<string>;
  /** The branches starting with `prefix`, others possibly listed with them, and their heads. */
  protected abstract listBranches(prefix: string): Promise<{ name: string; sha: string }[]>;
  protected abstract readChecks(revision: string, branch: string): Promise<CommitCheck[]>;
  /** Whether a merged change request published the draft at exactly `sha`. */
  protected abstract isPublished(sha: string): Promise<boolean>;

  /** `load`, answered across requests where every one of `shas` is an object id, `name` telling its answers apart. */
  protected async acrossRequests<T>(
    cache: BoundedCache<T>,
    shas: readonly string[],
    name: string,
    load: () => Promise<T>,
  ): Promise<T> {
    if (!shas.every((sha) => GIT_SHA.test(sha))) return load();

    // The LFS URL names the repository.
    const key = [this.lfsRemote.url, ...shas, name].join("\0");
    const cached = cache.get(key);

    if (cached !== undefined) return cached;

    const value = await load();

    if (value !== undefined) cache.set(key, value);

    return value;
  }

  // --- Repository listings ---

  /** The listings this request made, keyed by ref, depth and path, so a scan lists a shared subtree once. */
  private readonly trees = new Map<string, Promise<TreeFile[]>>();

  /** Every blob below `path` on `ref`, or only those directly in it, none where there is no such directory. */
  protected abstract walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]>;

  protected async listTree(path: string, recursive = true): Promise<TreeFile[]> {
    const ref = await this.readRef();

    return memoized(this.trees, `${ref}:${recursive}:${path}`, () =>
      this.walkTree(path, ref, recursive),
    );
  }

  /** Only the roots a collection reads from, filtered from its directory's listing, or a literal pattern's file from its directory's blobs. */
  protected async globPaths(col: CollectionManifestEntry): Promise<TreeFile[]> {
    const trees = await Promise.all(
      globRoots(col).map(async ({ path, file }) => {
        const outer = foldedRoots(this.schemas).find((root) => isWithinDir(path, root));
        const files = await this.listTree(outer ?? projectPath(dirname(path)), outer !== undefined);

        // Literal siblings share a listing, but each contributes only its own file.
        if (file) return files.filter((entry) => entry.path === path);

        return outer === path ? files : files.filter((entry) => isWithinDir(entry.path, path));
      }),
    );

    return trees.flat();
  }

  protected override invalidate(): void {
    super.invalidate();
    this.trees.clear();
    this.heads.clear();
    this.drafts.clear();
  }

  override async existingMedia(paths: readonly string[]): Promise<Set<string>> {
    const wanted = new Map(
      paths
        .filter((path) => libraryPathError(path, this.library.extensions) == null)
        .map((path) => [join(this.mediaDirectory, path), path]),
    );

    if (wanted.size === 0) return new Set();

    const present = await this.presentFiles([...wanted.keys()]);

    return new Set(
      Iterator.from(present)
        .map((path) => wanted.get(path))
        .filter((path) => path !== undefined),
    );
  }

  /** The repository paths among `repoPaths` that hold a file, others possibly listed with them. */
  protected abstract presentFiles(repoPaths: readonly string[]): Promise<Iterable<string>>;

  /** A blob's bytes by its id. */
  protected abstract fetchBlob(sha: string): Promise<Response>;

  // --- Git LFS ---
  //
  // A media path `.gitattributes` routes through LFS goes to the LFS server and the commit carries the pointer.

  /** The git host's LFS server, reached with the editor's own token. */
  protected abstract readonly lfsRemote: LfsRemote;

  /** The `.gitattributes` of each commit this request reads. */
  private readonly attributes = new Map<string, Promise<((path: string) => boolean) | null>>();
  private lfsClient?: LfsClient;

  protected async isLfsTracked(path: string): Promise<boolean> {
    const ref = await this.readRef();
    const tracked = await memoized(this.attributes, ref, () =>
      this.acrossRequests(lfsMatchers, [ref], "", async () =>
        lfsMatcher((await found(this.fetchFileContent(".gitattributes", ref)))?.content ?? ""),
      ),
    );

    return tracked?.(path) ?? false;
  }

  /** A file cannot cross what `.gitattributes` routes through LFS, which would take converting it. */
  protected override async assertMediaMove(from: string, to: string): Promise<void> {
    const [source, target] = await Promise.all([this.isLfsTracked(from), this.isLfsTracked(to)]);

    if (source !== target) {
      throw new HttpError(
        "This file cannot be moved to that folder or type. Upload a separate copy there.",
        "invalid",
      );
    }
  }

  /** The git host's own LFS server, whatever `.lfsconfig` names, since anybody who can push could point the CMS elsewhere. */
  private lfs(): LfsClient {
    return (this.lfsClient ??= new LfsClient(this.lfsRemote));
  }

  /** The object `bytes` point to, from the git host's LFS server, or null where they are no pointer. */
  protected async servePointer(
    bytes: Uint8Array,
    version: string,
    range?: ByteRange,
  ): Promise<MediaContent | null> {
    const pointer = pointerIn(bytes);

    return pointer && { ...(await this.lfs().serve(pointer, range)), version };
  }

  /** A URL naming the blob it shows is answered by that blob, so no ref is read. A range stays on the path, since the blob APIs serve none. */
  override async readMedia(
    path: string,
    range?: ByteRange,
    version?: string,
  ): Promise<MediaContent> {
    if (range || !version || !GIT_SHA.test(version)) return super.readMedia(path, range);

    // Only checked, the blob itself being all that is read.
    this.mediaRepoPath(path);

    const response = await this.fetchBlob(version);

    if (!response.body) return { body: null, version };

    const { head, body } = await peek(response.body, MAX_POINTER_SIZE);
    const object = await this.servePointer(head, version);

    if (!object) return { body, version };

    await body.cancel();

    return object;
  }

  /** A changed file as the review shows it, the object where the file is an LFS pointer. */
  protected async reviewBytes(bytes: Uint8Array, url: string): Promise<ReviewFile> {
    const pointer = pointerIn(bytes);

    if (!pointer) return reviewFile(bytes, url);

    const unread = { url, size: pointer.size };

    if (pointer.size > MAX_REVIEW_BYTES) return unread;

    // An object the LFS server does not hand out is no reason to block the review.
    try {
      const object = await mediaStream(await this.lfs().serve(pointer));

      return reviewFile(await new Response(object).bytes(), url);
    } catch {
      return unread;
    }
  }

  protected async writeMedia(
    repoPath: string,
    { body, size, sha256 }: MediaUpload,
    overwrite: boolean,
  ): Promise<void> {
    // A stale listing must not turn a create into a replace.
    const commit = (content: string | Base64Content) =>
      this.commitFile(repoPath, content, `upload ${repoPath}`, {
        precondition: overwrite ? undefined : { absent: true },
      });

    // An empty file is the pointer of an empty file, so LFS passes it through as it is.
    const tracked = size > 0 && (await this.isLfsTracked(repoPath));

    try {
      if (tracked) {
        const object = { oid: sha256, size };

        await this.lfs().upload(object, body);
        await commit(formatPointer(object));
      } else {
        await commit(new Base64Content(() => body, size));
      }
    } catch (error) {
      if (overwrite || !(error instanceof HttpError && error.code === "occupied")) throw error;

      // A create that landed, its response lost, is sent again and finds its own bytes there.
      this.invalidate();

      // The file itself, which a backend answers with for an LFS pointer too.
      const file = await mediaStream(await this.readRepoMedia(repoPath));
      const stored = await sha256Stream(file, size);

      if (stored.oid !== sha256 || stored.size !== size) throw error;
    }
  }

  /** Read once between writes, so a publish mid-request cannot mix revisions. */
  private currentHeads(): Promise<Heads<Head>> {
    return memoized(this.heads, this.branch, () => this.readHeads());
  }

  /** The commit the next draft commit builds on, none where the draft starts from the default branch. */
  protected async draftHead(): Promise<Head | null> {
    return (await this.currentHeads()).draft;
  }

  /** The commit a write builds on, refused where the request relies on a scan of another. */
  protected async parentHead(): Promise<Head> {
    const parent = (await this.draftHead()) ?? (await this.defaultHead());

    if (this.scanned !== undefined && parent.sha !== this.scanned) throw changedSinceScan();

    return parent;
  }

  protected async defaultHead(): Promise<Head> {
    const { base } = await this.currentHeads();

    if (!base) {
      throw new HttpError(`The branch "${this.defaultBranch}" does not exist.`, "notFound");
    }

    return base;
  }

  private async comparison(ref: string): Promise<ReviewedComparison> {
    const { sha: head } = await this.defaultHead();

    return this.acrossRequests(comparisons, [head, ref], "", async () => {
      const { commits, changes, ...comparison } = await this.compareDraft(head, ref);
      const written = commits
        ?.map(({ message }) => message)
        .filter((message) => message !== BUILD_MESSAGE);

      return {
        ...comparison,
        built: commits?.findLast((commit) => !isMarked(commit)),
        changes: markPreReviewed(changes, written),
      };
    });
  }

  private async readDraft(fresh = false): Promise<RemoteDraft<Head> | null> {
    // A write is checked against the branches as they stand, not as this request first read them.
    if (fresh) this.invalidate();

    const head = await this.draftHead();

    if (!head) return null;

    const [contents, comparison] = await Promise.all([
      this.contentsOf(head),
      this.comparison(head.sha),
    ]);
    const draft = { head, contents, ...comparison };
    const base = await this.defaultHead();
    // Publishing moves the default branch, but a host may list the merge only after it.
    const settled = Date.now() - base.date > UNREPORTED_WINDOW;
    const ask = () => this.isPublished(head.sha);
    const published = () =>
      settled ? this.acrossRequests(publications, [base.sha, head.sha], this.branch, ask) : ask();

    // A branch whose deletion failed after its publication only holds what is live already.
    // Where a rule keeps it, the editor can still update it.
    if ((await this.isBehind(draft)) && (await published())) {
      const isGone = await this.invalidating(() => this.dropBranch(head));

      return isGone ? null : { ...draft, changes: [] };
    }

    return draft;
  }

  /** Deletes a draft branch that holds nothing to publish, where a rule may keep it. */
  protected async dropBranch(head: Revision): Promise<boolean> {
    try {
      return await this.deleteBranch(head);
    } catch (error) {
      console.warn("[astronaut-cms] The draft branch was not deleted:", error);

      return false;
    }
  }

  /** Why the provider declined to merge the draft by the state it reports, the revision's checks telling a held back one apart. */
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
      state !== undefined && CHECKED_STATES.has(state)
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
    return memoized(this.drafts, this.branch, () => this.readDraft());
  }

  // The head's commit rather than the branch name, so every read of one request sees one revision.
  protected async readRef(): Promise<string> {
    if (this.options.revision !== undefined) return this.options.revision;

    return ((await this.draftHead()) ?? (await this.defaultHead())).sha;
  }

  private async isBehind(draft: RemoteDraft<Head>): Promise<boolean> {
    return draft.behind ?? draft.base !== (await this.defaultHead()).sha;
  }

  async update(): Promise<void> {
    const draft = await this.currentDraft();

    if (!draft || !(await this.isBehind(draft))) return;

    const message = this.draftMessage(`merge ${this.defaultBranch} into ${this.branch}`, []);

    await this.invalidating(() => this.doUpdate(message));
  }

  async getChanges(): Promise<Draft> {
    const draft = await this.currentDraft();

    if (!draft) return { changes: [], digest: "", behind: false };

    const behind = await this.isBehind(draft);

    if (!draft.changes.length) return { changes: [], digest: "", behind };

    return {
      changes: draft.changes,
      digest: changesetDigest(draft.changes, draft.contents, draft.base),
      revision: draft.head.sha,
      branch: this.branch,
      behind,
    };
  }

  /** Recheck the provider before a write, even if this request already read the draft. */
  private async reviewedDraft(digest: string, write: boolean): Promise<RemoteDraft<Head>> {
    const draft = await (write ? this.readDraft(true) : this.currentDraft());

    if (
      !draft?.changes.length ||
      digest !== changesetDigest(draft.changes, draft.contents, draft.base)
    ) {
      throw changedAfterReview();
    }

    return draft;
  }

  async publish(digest: string): Promise<void> {
    const { head } = await this.reviewedDraft(digest, true);

    await this.invalidating(async () => {
      try {
        await this.mergeIntoDefault(head);
      } catch (error) {
        // Required checks never run on a head marked to skip builds, so only their refusal starts one.
        if (!isMarked(head) || !isHeldForChecks(error)) throw error;

        const sha = await this.commitEmpty(head, BUILD_MESSAGE);

        await this.mergeIntoDefault({ sha, date: Date.now() });
      }
    });
  }

  async discard(digest: string, path?: string): Promise<void> {
    const { head, base, changes } = await this.reviewedDraft(digest, true);
    const change = path === undefined ? undefined : changeAt(changes, path);

    await this.invalidating(async () => {
      if (change && changes.length > 1) {
        await this.restoreFiles(changedPaths(change), base, `discard changes to ${change.path}`);
      } else if (!(await this.deleteBranch(head))) {
        // A draft branch exists only while it holds changes, so the last one takes it along.
        throw changedAfterReview();
      }
    });
  }

  async getChangeDetail(path: string, digest: string): Promise<ChangeDetail> {
    const { head, base, changes } = await this.reviewedDraft(digest, false);

    return changeDetail(
      changes,
      path,
      (source) => this.changeFile(source, base),
      () => this.changeFile(path, head.sha),
    );
  }

  private async deployment(branch: string, head: Commit): Promise<Deployment> {
    // Hosts and CI skip a marked draft, so nothing reports on it, only on what was built before.
    if (branch === this.branch && isMarked(head)) {
      const { built } = await this.comparison(head.sha);
      // Left out where it cannot be read, since starting a build does not depend on it.
      const earlier =
        built &&
        (await this.deployment(branch, built).then(
          ({ state }) => state,
          () => undefined,
        ));

      return { state: "idle", revision: head.sha, earlier };
    }

    const checks = await this.readChecks(head.sha, branch);

    return { ...deploymentOf(head, checks, this.deploymentChecks), revision: head.sha };
  }

  async getDeployment(target: DeploymentTarget): Promise<Deployment | null> {
    const { draft, base } = await this.currentHeads();
    const [branch, head] = target === "preview" ? [this.branch, draft] : [this.defaultBranch, base];

    return head && this.deployment(branch, head);
  }

  async buildBranch(retry = false): Promise<void> {
    const head = await this.draftHead();

    if (!head) return;

    if (retry) {
      const { state } = await this.deployment(this.branch, head);

      if (state !== "failure" && state !== "unknown") return;
    } else if (!isMarked(head)) return;

    await this.invalidating(() => this.commitEmpty(head, BUILD_MESSAGE));
  }
}
