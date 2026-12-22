/**
 * The media library of an object store, as a control plane.
 * Every upload decision is signed into the URL the browser sends the bytes to.
 * A key is written once, so whatever it serves can be cached as immutable: an upload names its key
 * by its content hash, and a rename copies rather than moves, leaving the source to whatever still uses it.
 */
import type {
  MediaBackend,
  MediaContent,
  MediaTrash,
  UploadIntent,
  UploadTicket,
} from "@/server/storage/types";
import type { MediaFile, TrashedFile } from "@/shared/types";
import type { MediaServerConfig } from "@/integration/types";
import { HttpError } from "@/server/errors";
import { getErrorStatus } from "@/server/storage/types";
import { libraryPathError } from "@/shared/validation";
import { mediaPathIssue } from "@/shared/paths";
import { inParallel } from "@/shared/parallel";
import {
  isLibraryFile,
  isActiveContentType,
  mediaContentType,
  remoteMediaUrl,
  type ClientLibrary,
} from "@/shared/media";
import { S3Store, s3Credentials, type MediaStore, type UploadTerms } from "@/media/s3-store";
import { assertLibraryPath, assertSize, occupied } from "@/server/library-path";

/**
 * Where a deletion goes instead of being dropped, since an object store keeps no history.
 * It is no library path, since `toKey` refuses hidden segments. A lifecycle rule decides how long a
 * deletion stays undoable, and a public bucket serves these keys until then.
 */
const TRASH_SEGMENT = ".trash";

/** A trash id is `.trash/<deleted-at>-<original path>`, and the all-digit timestamp keeps the split unambiguous. */
const trashId = (path: string, at: number): string => `${TRASH_SEGMENT}/${at}-${path}`;

/** The deletion an id names, or null for anything `trashId` could not have issued. */
function parseTrashId(id: string): { path: string; deletedAt: number } | null {
  const entry = id.slice(TRASH_SEGMENT.length + 1);
  const dash = entry.indexOf("-");
  const deletedAt = Number(entry.slice(0, dash));
  const path = entry.slice(dash + 1);
  const issued =
    Number.isSafeInteger(deletedAt) &&
    mediaPathIssue(path) === null &&
    isLibraryFile(path, null) &&
    trashId(path, deletedAt) === id;

  return issued ? { deletedAt, path } : null;
}

export class ObjectStoreLibrary implements MediaBackend, MediaTrash {
  private readonly store: MediaStore;
  private readonly config: Pick<MediaServerConfig, "publicUrl" | "prefix">;
  protected readonly library: ClientLibrary;

  constructor(
    store: MediaStore,
    config: Pick<MediaServerConfig, "publicUrl" | "prefix">,
    library: ClientLibrary,
  ) {
    this.store = store;
    this.config = config;
    this.library = library;
  }

  /** The library on its configured store, credentials read through `read`. */
  static open(
    config: MediaServerConfig,
    library: ClientLibrary,
    read: (name: string) => string | undefined,
  ): ObjectStoreLibrary {
    return new ObjectStoreLibrary(new S3Store(config.s3, s3Credentials(read)), config, library);
  }

  /** A library path, checked and lowered to the store key it addresses. */
  protected toKey(path: string): string {
    assertLibraryPath(path, this.library.extensions);

    return `${this.config.prefix}${path}`;
  }

  /** What an upload is allowed to be, settled from the path alone. */
  private terms(path: string, length: number, sha256: string): UploadTerms {
    assertSize(length, this.library);

    const contentType = mediaContentType(path);

    return {
      length,
      sha256,
      contentType,
      attachment: isActiveContentType(contentType),
    };
  }

  /**
   * Copies an object onto a library key unless one is there, checked first since not every store
   * honours the copy condition. Answers whether it copied.
   */
  private async copyInto(from: string, key: string): Promise<boolean> {
    if (await this.store.head(key)) return false;

    try {
      await this.store.copy(from, key);
    } catch (err) {
      if (getErrorStatus(err) === 412) return false;

      throw err;
    }

    return true;
  }

  /** Whether `path` is one this library could hold, without asking the store. */
  admits(path: string): boolean {
    return libraryPathError(path, this.library.extensions) === null;
  }

  /** One HEAD per path, so a check never lists a library that may hold thousands of files. */
  async headMedia(paths: readonly string[]): Promise<Map<string, number | undefined>> {
    const found = new Map<string, number | undefined>();
    const candidates = [...new Set(paths)].filter((path) => this.admits(path));

    await inParallel(candidates, async (path) => {
      const object = await this.store.head(`${this.config.prefix}${path}`);

      if (object) found.set(path, object.modified);
    });

    return found;
  }

  async existingMedia(paths: readonly string[]): Promise<Set<string>> {
    return new Set((await this.headMedia(paths)).keys());
  }

  async listMedia(): Promise<MediaFile[]> {
    const objects = await this.store.list(this.config.prefix);

    return objects
      .map(({ key, size, modified }) => ({
        path: key.slice(this.config.prefix.length),
        size,
        ...(modified !== undefined && { modified }),
      }))
      .filter((file) => this.admits(file.path));
  }

  /** The public URL a library file is served under, which the admin addresses directly. */
  async readMedia(path: string): Promise<MediaContent> {
    // Checked exactly as a write is, so no read reaches the trash or leaves the library.
    this.toKey(path);

    return { download: remoteMediaUrl(path, this.config.publicUrl) };
  }

  /** A library file's bytes, from the store rather than through `publicUrl`. */
  download(path: string): Promise<ReadableStream<Uint8Array>> {
    return this.store.get(this.toKey(path));
  }

  /** Signs an upload of only the bytes `sha256` names, none where the store takes no direct one. */
  async presign(path: string, { size, sha256 }: UploadIntent) {
    return this.store.presignUpload(this.toKey(path), this.terms(path, size, sha256));
  }

  /** Never over an existing object, whatever the caller asks. */
  async beginUpload(path: string, intent: UploadIntent): Promise<UploadTicket> {
    const presigned = await this.presign(path, intent);

    // No HEAD first, the signed precondition makes the store refuse an occupied key.
    return presigned ? { direct: true, ...presigned } : { direct: false };
  }

  /**
   * Copies, keeping the source for a published page or another draft that still uses it, until cleanup trashes it.
   * The caller names `to` by the source's content hash, so an object already there holds the same bytes.
   */
  async renameMedia(from: string, to: string): Promise<void> {
    const source = this.toKey(from);
    const target = this.toKey(to);

    if (source !== target) await this.copyInto(source, target);
  }

  async deleteMedia(path: string): Promise<void> {
    const key = this.toKey(path);

    await this.store.copy(key, `${this.config.prefix}${trashId(path, Date.now())}`);
    await this.store.remove(key);
  }

  /** Newest first, since a restore is nearly always undoing the last thing done. */
  async listTrash(): Promise<TrashedFile[]> {
    const objects = await this.store.list(`${this.config.prefix}${TRASH_SEGMENT}/`);

    return objects
      .map(({ key, size }) => {
        const id = key.slice(this.config.prefix.length);
        const parsed = parseTrashId(id);

        return parsed && { id, size, ...parsed };
      })
      .filter((file) => file !== null)
      .sort((a, b) => b.deletedAt - a.deletedAt);
  }

  async restoreMedia(id: string): Promise<void> {
    const { path } = this.parsed(id);
    // Through the same admission as a write, so the trash is no way around the extensions.
    const key = this.toKey(path);
    const trashed = `${this.config.prefix}${id}`;

    if (!(await this.copyInto(trashed, key))) throw occupied(path);

    await this.store.remove(trashed);
  }

  async purgeTrash(id: string): Promise<void> {
    this.parsed(id);

    await this.store.remove(`${this.config.prefix}${id}`);
  }

  /** A trash id the library actually issued, rather than any key a caller spells. */
  private parsed(id: string): { path: string; deletedAt: number } {
    const parsed = parseTrashId(id);

    if (!parsed) throw new HttpError(`"${id}" is not a deleted file.`, "invalid");

    return parsed;
  }
}
