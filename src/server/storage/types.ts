import type { ByteRange, PartialContent } from "@/shared/http";
import type {
  EntryMeta,
  EntryContent,
  ChangeDetail,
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

export type { BuildMode } from "@/integration/config-schema";

/** A single review snapshot for the editor and preview controls. */
export interface Draft {
  changes: FileChange[];
  digest: string;
  branch?: string;
  revision?: string;
  behind: boolean;
}

/**
 * A file as it was read, with the state a write is based on: a commit id on GitLab,
 * a blob hash on GitHub, a content digest locally.
 * Opaque, compared only against itself, and absent where a backend has none.
 * Not interchangeable with {@link MediaFile.version}, which names bytes for a URL.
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

/** Whether a call failed with this errno, such as `ENOENT`. */
export const isErrnoCode = (err: unknown, code: string): err is Error & { code: string } =>
  Error.isError(err) && "code" in err && err.code === code;

/** Absence, in the dialect of every backend: a provider 404 or a filesystem `ENOENT`. */
export const isNotFound = (err: unknown): boolean =>
  getErrorStatus(err) === 404 || isErrnoCode(err, "ENOENT");

/** Only absence counts as missing. Authentication, rate limit and service errors propagate. */
export async function found<T>(lookup: Promise<T>): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (err) {
    if (isNotFound(err)) return undefined;

    throw err;
  }
}

/** What a write requires of the path it claims: the state it was based on, or that there was none. */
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

/** Where the bytes of a library file come from: a URL the route fetches with the range asked for, or the body itself. */
export type MediaContent = {
  /** Names the contents where the backend knows it. The route caches immutably only when the URL's version matches, and it is the entity tag. */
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
export type EntryReader = Pick<StorageBackend, "listEntries" | "readTexts" | "revision">;

/** An entry rewritten by a rename of something it references. */
export type EntryEdit = EntryContent & { collection: string };

/** Content storage, as the operation registry addresses it. An object store's media library is declared apart, see `server/media.ts`. */
export interface StorageBackend {
  /** Names the content the reads see, which changes with every write, empty where nothing does. */
  revision(): Promise<string>;
  listEntries(collection: string): Promise<StoredEntryMeta[]>;
  getEntry(collection: string, id: string): Promise<EntryContent>;
  /**
   * The entries a listing reported, read in bulk where the backend can, undefined for one that does not parse.
   * `versioned` for entries to be written, which a bulk read may not name a version of.
   */
  readEntries(
    metas: readonly EntryMeta[],
    versioned?: boolean,
  ): Promise<(EntryContent | undefined)[]>;
  /** The texts of files listings reported, read in bulk where the backend can, undefined for a missing one. */
  readTexts(paths: readonly string[]): Promise<(string | undefined)[]>;
  /** Answers with the entry's new version, absent for a backend that names none. */
  saveEntry(collection: string, id: string, data: SaveEntryRequest): Promise<string | undefined>;
  /** Takes the {@link VersionedContent} version its caller read, so a write cannot discard one that landed in between. Absent means whatever is there. */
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
  /** Writes the whole file of a source collection, refused where it is no longer at `expectedVersion`. */
  saveSource(
    collection: string,
    content: string,
    expectedVersion?: string,
  ): Promise<string | undefined>;

  /** Publishes the changeset `digest` names, and nothing written after the editor reviewed it. */
  publish(digest: string): Promise<void>;
  update(): Promise<void>;
  /** Takes back the change at `path`, or without one the whole changeset `digest` names. */
  discard(digest: string, path?: string): Promise<void>;
  /** Where the deployment of the target's branch stands, null without that branch. */
  getDeployment(target: DeploymentTarget): Promise<Deployment | null>;
  /** Starts a build of an unbuilt draft or retries a failed or unreported build. */
  buildBranch(retry?: boolean): Promise<void>;
  /** Everything pending since the last publish, as one reviewable unit. */
  getChanges(): Promise<Draft>;
  getChangeDetail(path: string, digest: string): Promise<ChangeDetail>;
}

/** Where an object-store upload's bytes go: straight to the store, or through the route into its dev stand-in. */
export type UploadTicket = ({ direct: true } & PresignedUpload) | { direct: false };

/** Bytes on their way through the route, as they arrive rather than gathered first. */
export interface MediaUpload {
  body: ReadableStream<Uint8Array>;
  /** What the request declared, which the body is held to. */
  size: number;
  /** Hex SHA-256 of the body, which names it on an LFS server. */
  sha256: string;
}

/** What an object-store upload is to be, declared before its bytes are sent. */
export interface UploadIntent {
  size: number;
  /** Hex SHA-256 of the bytes, which the store checks the upload against. */
  sha256: string;
}

/** The media library, the repository itself or an object store, under one contract. */
export interface MediaBackend {
  listMedia(): Promise<MediaFile[]>;
  /** The size of each of at most a batch of `paths`, where a listing leaves sizes out. */
  mediaSizes?(paths: readonly string[]): Promise<Record<string, number | undefined>>;
  /** Which of `paths` the library holds, answered however is cheapest for it. */
  existingMedia(paths: readonly string[]): Promise<Set<string>>;
  /** Those of `paths` the library holds, with when each was written, without listing it, for an object store. */
  headMedia?(paths: readonly string[]): Promise<Map<string, number | undefined>>;
  /** Where to put the bytes of an object-store file, present for the store and its dev stand-in. Nothing is reserved, the destination is claimed on arrival. */
  beginUpload?(path: string, intent: UploadIntent): Promise<UploadTicket>;
  /** Takes the bytes through this server, present for the repository library and the dev stand-in. */
  uploadMedia?(path: string, upload: MediaUpload, overwrite: boolean): Promise<void>;
  renameMedia(from: string, to: string): Promise<void>;
  deleteMedia(path: string): Promise<void>;
  /**
   * A backend handing over bytes honours `range` and says so with `partial`, a download URL leaving it to the route.
   * `version` is what the URL names, which a backend may read the bytes by.
   */
  readMedia(path: string, range?: ByteRange, version?: string): Promise<MediaContent>;
}

/** The deletions of an object store that can still be undone, where a repository keeps them in git. */
export interface MediaTrash {
  listTrash(): Promise<TrashedFile[]>;
  restoreMedia(id: string): Promise<void>;
  purgeTrash(id: string): Promise<void>;
}

export const keepsTrash = (media: MediaBackend): media is MediaBackend & MediaTrash =>
  "listTrash" in media;
