import type { ByteRange, PartialContent } from "@/shared/http";
import type {
  EntryMeta,
  EntryContent,
  FileChange,
  FileCollectionInfo,
  Deployment,
  DeploymentTarget,
  MediaFile,
  SaveEntryRequest,
  SourceContent,
  TrashedFile,
} from "@/shared/types";
import type { PresignedUpload } from "@/media/s3-store";
import { ApiError } from "@/server/errors";
import { occupied } from "@/server/library-path";

export type { BuildMode, PublishMode } from "@/integration/config-schema";

/**
 * The draft branch's standing relative to the default branch. What is *on* the
 * branch is the changeset (see `getChanges`); this only covers what the
 * changeset cannot say: where it lives, whether the default branch has moved on,
 * and where to review it.
 */
export interface BranchStatus {
  /** Draft branch name, empty for a backend without one. */
  branch: string;
  /** Commits the default branch is ahead of the draft, i.e. what `update` would merge in. */
  behind: number;
  changeRequestUrl?: string;
}

export interface ChangeRequestSummary {
  id: number;
  title: string;
  url: string;
}

/**
 * A file as it was read, with whatever the backend calls that state.
 *
 * The token a write hands back to say which state it was based on: a commit id
 * on GitLab, a blob hash on GitHub, a content digest against the working tree.
 * Opaque, and compared only against itself. A backend with nothing to name a
 * state by returns none, and the write then takes the last word as it always
 * did. ({@link MediaFile.version} serves the other purpose a version can, naming
 * bytes so a URL can address them; the two are read from the same listings but
 * are not interchangeable.)
 */
export interface VersionedContent {
  content: string;
  version?: string;
}

/**
 * A write refused because the file moved under it: what the caller read is no
 * longer what is there.
 *
 * Distinct from {@link MergeConflictError}, which is the provider declining to
 * merge a branch. Both are the editor's to resolve, but only one of them is
 * resolved by reloading the entry, so the admin has to be able to tell them
 * apart, and the copy it shows is its own, translated, rather than a sentence
 * composed here.
 */
export class StaleWriteError extends Error {
  constructor(what: string) {
    super(`${what} changed since it was read.`);
    this.name = "StaleWriteError";
  }
}

export class MergeConflictError extends Error {
  constructor(message?: string) {
    super(message ?? "Merge conflict");
    this.name = "MergeConflictError";
  }
}

/** The HTTP status a failed provider call carried, if it was one. */
export const getErrorStatus = (err: unknown): number | undefined =>
  err instanceof ApiError ? err.status : undefined;

/** Whether a call failed with this code: an errno such as `ENOENT`, or a child process's exit code. */
export const isErrnoCode = (
  err: unknown,
  code: string | number,
): err is Error & { code: string | number } =>
  Error.isError(err) && "code" in err && err.code === code;

/** Absence, in the dialect of every backend: a provider 404 or a filesystem `ENOENT`. */
export const isNotFound = (err: unknown): boolean =>
  getErrorStatus(err) === 404 || isErrnoCode(err, "ENOENT");

/**
 * Whether a lookup found its target. Only a provider 404 counts as absent:
 * reading an auth failure, a rate limit or an outage that way would report a
 * draft branch as missing, silently hiding its changes behind the default branch
 * and letting a later write try to recreate a branch that already exists.
 */
export async function exists(lookup: Promise<unknown>): Promise<boolean> {
  return (await found(lookup.then(() => true))) ?? false;
}

/** What a lookup found, or undefined for a provider 404, as {@link exists} reads it. */
export async function found<T>(lookup: Promise<T>): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (err) {
    if (isNotFound(err)) return undefined;

    throw err;
  }
}

/**
 * What a write requires of the path it is claiming, as one value: the state it
 * was based on, or that there was no state at all. Two separate parameters could
 * say both at once, which means nothing and left each backend to invent its own
 * precedence for the pair.
 */
export type Precondition = { version: string } | { absent: true };

/** The precondition an optional version stands for: none at all when it is absent. */
export function versioned(version?: string): Precondition | undefined {
  return version === undefined ? undefined : { version };
}

/** Whether the state a backend actually found satisfies the write's precondition. */
export function satisfies(actual: string | undefined, precondition: Precondition): boolean {
  return "absent" in precondition ? actual === undefined : actual === precondition.version;
}

/** The refusal of a write whose precondition failed: a path taken, or a file that changed. */
export const failedPrecondition = (path: string, precondition: Precondition): Error =>
  "absent" in precondition ? occupied(path) : new StaleWriteError(path);

/**
 * Where the bytes of one library file come from: a URL they can be downloaded
 * from, which the route fetches with the range it was asked for, or the body
 * itself. The route never redirects to the URL, so the admin's CSP need not
 * name the git host.
 */
export type MediaContent = {
  /**
   * What this file's contents are, where the backend knows it without asking for
   * it. The route serves an immutable cache only when the URL's version matches
   * this one, so the policy comes from the file rather than from whatever a
   * caller appended, and a backend that cannot say degrades to the short cache
   * rather than to a wrong one. It is also the answer's entity tag, which is
   * what makes that short cache end in a 304 rather than in the bytes again.
   */
  version?: string;
} & (
  | { download: string }
  | {
      body: BodyInit | null;
      /** How the range the backend was asked for was answered, absent without one. */
      partial?: PartialContent;
    }
);

/** An entry as a listing names it, with the hash of its file's contents where the backend has one. */
export type StoredEntryMeta = EntryMeta & { blob?: string };

/** What a reference scan reads, from the draft branch or the published one alike. */
export type EntryReader = Pick<StorageBackend, "listEntries" | "readEntry">;

/**
 * An entry rewritten by a rename of something it references, written only where
 * the file is still at the version it was read at.
 */
export type EntryEdit = EntryContent & { collection: string };

/**
 * Content storage, as the operation registry addresses it. The media library is
 * part of it for a repository backend and configured separately for an object
 * store (see `server/media.ts`), which is why the two halves are declared apart.
 */
export interface StorageBackend {
  listEntries(collection: string): Promise<StoredEntryMeta[]>;
  getEntry(collection: string, id: string): Promise<EntryContent>;
  /** The entry a listing reported, read without looking it up in the listing again. */
  readEntry(meta: EntryMeta): Promise<EntryContent>;
  /**
   * Answers with the version the entry now has, so the editor that saved can
   * keep editing without its next write looking stale. Absent for a backend that
   * names no versions.
   */
  saveEntry(collection: string, id: string, data: SaveEntryRequest): Promise<string | undefined>;
  /**
   * Each takes the {@link VersionedContent} version its caller read, so a write
   * cannot silently discard one that landed in between. Absent means "whatever
   * is there now", which is what a caller with nothing to compare against can
   * honestly claim.
   */
  deleteEntry(collection: string, id: string, expectedVersion?: string): Promise<void>;
  /** Moves the entry, writing `edits`, the entries referencing it, in the same commit. */
  renameEntry(
    collection: string,
    oldId: string,
    newId: string,
    expectedVersion?: string,
    edits?: readonly EntryEdit[],
  ): Promise<void>;
  /**
   * Writes `edits` in one commit. Where the renamed file is in the repository
   * library, `media` names it, and it moves in that commit too.
   */
  updateReferences(
    edits: readonly EntryEdit[],
    message: string,
    media?: { from: string; to: string },
  ): Promise<void>;
  duplicateEntry(collection: string, sourceId: string, targetId: string): Promise<void>;
  reorderEntries(collection: string, ids: string[], expectedVersion?: string): Promise<void>;
  getFileLayout(collection: string): Promise<FileCollectionInfo>;
  /** The file of a source collection as text, empty where it does not exist yet. */
  getSource(collection: string): Promise<SourceContent>;
  /**
   * Writes the whole file of a source collection, answering with its new
   * version as {@link saveEntry} does. Refused where the file is no longer at
   * `expectedVersion`.
   */
  saveSource(
    collection: string,
    content: string,
    expectedVersion?: string,
  ): Promise<string | undefined>;

  /**
   * Publishes the changeset `digest` names (see `changesetDigest`), and nothing
   * written after the editor reviewed it.
   */
  publish(digest: string): Promise<void>;
  update(): Promise<void>;
  discard(): Promise<void>;
  getStatus(): Promise<BranchStatus>;
  /** Where the deployment of the target's branch stands, null without that branch. */
  getDeployment(target: DeploymentTarget): Promise<Deployment | null>;
  /** Starts a build of the draft branch when its head is marked for hosts to skip. */
  buildBranch(): Promise<void>;
  /** Everything pending since the last publish, as one reviewable unit. */
  getChanges(): Promise<FileChange[]>;
}

/**
 * Where an upload's bytes go: straight to an object store, or through the route
 * into a repository. A repository path Git LFS tracks takes its SHA-256 along,
 * since the object is named by it before the first byte is sent.
 */
export type UploadTicket = ({ direct: true } & PresignedUpload) | { direct: false; lfs: boolean };

/** Bytes on their way through the route, as they arrive rather than gathered first. */
export interface MediaUpload {
  body: ReadableStream<Uint8Array>;
  /** What the request declared, which the body is held to. */
  size: number;
  /** Hex SHA-256 of the body, which a ticket with `lfs` asked for. */
  sha256?: string;
}

/**
 * The media library, whether it is the repository itself or an object store.
 * One contract for both, so nothing above this layer branches on which it is.
 */
export interface MediaBackend {
  listMedia(): Promise<MediaFile[]>;
  /** Which of `paths` the library holds, answered however is cheapest for it. */
  existingMedia(paths: readonly string[]): Promise<Set<string>>;
  /**
   * Where to put the bytes for `path`, decided before any of them exist. Nothing
   * is reserved by this call: a ticket says only that the request is allowed in
   * principle, and the destination is claimed on arrival.
   */
  beginUpload(path: string, size: number, overwrite: boolean): Promise<UploadTicket>;
  /** Takes the bytes through this server, present only for a repository library, which hands out no URL. */
  uploadMedia?(path: string, upload: MediaUpload, overwrite: boolean): Promise<void>;
  renameMedia(from: string, to: string): Promise<void>;
  deleteMedia(path: string): Promise<void>;
  /**
   * A backend handing over bytes honours `range` and says so with `partial`, so
   * a seek in a large video never reads the whole file. A download URL leaves
   * the range to the route, which asks the URL for it.
   */
  readMedia(path: string, range?: ByteRange): Promise<MediaContent>;
  /**
   * Deletions that can still be undone. Empty for a library whose deletions are
   * a commit, since git keeps those whether or not the CMS offers a trash.
   */
  listTrash(): Promise<TrashedFile[]>;
  restoreMedia(id: string): Promise<void>;
  purgeTrash(id: string): Promise<void>;
}
