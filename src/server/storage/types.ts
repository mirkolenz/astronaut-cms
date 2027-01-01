import type { ByteRange, PartialContent } from "@/shared/http";
import type { EntryMeta, EntryContent, FileChange, MediaFile } from "@/shared/types";
import type { StorageBase } from "@/server/storage/base";
import type { PresignedUpload } from "@/media/s3-store";
import { ApiError, HttpError } from "@/server/errors";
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
  constructor() {
    super("Merge conflict");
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

/** The refusal of a write whose references were read at another revision. */
export const changedSinceScan = (): HttpError =>
  new HttpError(
    "The content changed since its references were read. Nothing was written, try again.",
    "staleReferences",
  );

/** What a write requires of the path it claims: the state it was based on, or that there was none. */
export type Precondition = { version: string } | { absent: true };

/** The precondition an optional version stands for: none at all when it is absent. */
export const versioned = (version?: string | null): Precondition | undefined =>
  version == null ? undefined : { version };

/** The precondition of a save, which without a version is of something new. */
export const claimed = (version?: string | null): Precondition =>
  version == null ? { absent: true } : { version };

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

/** What listings and reference scans read, from the draft branch or the published one alike. */
export type EntryReader = Pick<
  StorageBase,
  "listEntries" | "readEntries" | "readTexts" | "revision"
>;

/** An entry rewritten by a rename of something it references. */
export type EntryEdit = EntryContent & { collection: string };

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
