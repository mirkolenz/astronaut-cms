/**
 * The media library from the admin's side: a URL for every file, and the upload.
 *
 * A library served from a public base needs no server, as the key is the URL. Any other
 * goes through `GET .../media/<path>`, which answers with the bytes, never a redirect to the Git host,
 * so the CSP need not name it. Versioned URLs let private media revalidate.
 */
import { config } from "@/client/lib/config";
// The shared instance `@/client/i18n` initializes, without the browser storage that module reads on import.
import i18n from "i18next";
import { basename } from "pathe";
import { API_MEDIA, API_UPLOAD } from "@/shared/auth";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  encodeKeyPath,
  isTransactionalMedia,
  libraryIssue,
  mediaContentType,
  mediaKind,
  mediaLibraries,
  mediaLibrary,
  remoteMediaUrl,
  thumbnailPath,
  type MediaKind,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import type { MediaFile } from "@/shared/types";
import {
  DEFAULT_UPLOADS,
  libraryPathError,
  repoMediaWriteError,
  repoMediaWriteIssue,
} from "@/shared/validation";
import { hooks } from "virtual:astronaut-cms/ui";
import { call, cmsFetch, ok } from "@/client/lib/api";
import { dirSegments } from "@/client/lib/entry-tree";
import { contactName, isTransient, PlatformError } from "@/client/lib/errors";
import { apiUrl, fileUrl } from "@/client/lib/routes";
import { CmsError, errorCode } from "@/shared/errors";
import { sleep } from "@/shared/parallel";

/** What the admin calls a library: the configured label, or the translated default. */
export function libraryLabel(library: MediaLibraryId): string {
  return mediaLibrary(config.media, library).label ?? i18n.t(($) => $.media.libraries[library]);
}

/**
 * Where the admin loads one library file from. Takes the listing's own record,
 * so the URL carries the version for conditional requests,
 * and a file the listing does not have is never asked for.
 */
export function mediaUrl(
  library: MediaLibraryId,
  { path, version }: Pick<MediaFile, "path" | "version">,
): string {
  const s3 = library === "s3" ? config.media.s3 : null;

  // A store's key is written once, so its public URL already names these bytes.
  if (s3 && s3.directory == null) return remoteMediaUrl(path, s3.publicUrl);

  const url = apiUrl(`${API_MEDIA}/${library}/${encodeKeyPath(path)}`);

  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

/** Where the admin loads a small preview of a file from: its thumbnail, where the build made one, then the file itself. */
export const previewUrls = (library: MediaLibraryId, file: MediaFile): string[] => [
  ...(file.thumbnail ? [fileUrl(thumbnailPath(file.thumbnail))] : []),
  mediaUrl(library, file),
];

/** The paths of a library that are already a file or a folder holding files. */
export const takenPaths = (files: readonly MediaFile[]): Set<string> =>
  new Set(files.flatMap((file) => dirSegments(file.path).map(({ path }) => path)));

export function searchMedia(files: readonly MediaFile[], query: string): MediaFile[] {
  const term = query.trim().toLocaleLowerCase();

  return files.filter(({ path }) => path.toLocaleLowerCase().includes(term));
}

/**
 * What an upload control offers to pick: the library's own extensions where it
 * restricts them, narrowed to `kind` when one is asked for.
 */
export function uploadAccept(
  library: MediaLibraryId,
  kind?: Exclude<MediaKind, "file">,
): string | undefined {
  const extensions =
    mediaLibrary(config.media, library).extensions ?? (library === "repo" ? DEFAULT_UPLOADS : null);

  if (!extensions) return kind && `${kind}/*`;

  const offered = extensions.filter(
    (ext) =>
      (!kind || mediaKind(ext) === kind) &&
      (library !== "repo" || !repoMediaWriteIssue(ext, extensions)),
  );

  return offered.join(",") || undefined;
}

/** Asks the browser for files, without a file input in the page. */
export function pickFiles(accept: string | undefined, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");

    input.type = "file";
    input.multiple = multiple;

    if (accept) input.accept = accept;

    input.addEventListener("change", () => resolve([...(input.files ?? [])]));
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}

/** A file size in the admin's language, with the unit that suits it. */
export function formatSize(bytes: number): string {
  if (bytes === 0) return "--";

  const [value, unit] =
    bytes < 1024
      ? [bytes, "byte"]
      : bytes < 1024 ** 2
        ? [bytes / 1024, "kilobyte"]
        : [bytes / 1024 ** 2, "megabyte"];

  return new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit,
    maximumFractionDigits: 1,
  }).format(value);
}

const UPLOAD_ATTEMPTS = 5;
const RETRY_BACKOFF = 1000;
/** A server asking to wait longer is answered to the editor instead. */
const MAX_RETRY_WAIT = 60_000;

type UploadInfo = Pick<File, "name" | "size">;

/** Why a library refuses a file, in the editor's language, or null when it takes it. */
export function refusalOf(library: MediaLibraryId, { name, size }: UploadInfo): string | null {
  const limits = mediaLibrary(config.media, library);
  const repoIssue = library === "repo" ? repoMediaWriteIssue(name, limits.extensions) : null;

  switch (repoIssue ?? libraryIssue(limits, name, size)) {
    case "assetName":
      return i18n.t(($) => $.validation.assetName);
    case "length":
      return i18n.t(($) => $.validation.length);
    case "type":
      return i18n.t(($) => $.media.wrongType);
    case "tooLarge":
      return i18n.t(($) => $.media.tooLarge, { size: formatSize(limits.maxFileSize) });
    case "tooSmall":
      return i18n.t(($) => $.media.tooSmall, { size: formatSize(limits.minFileSize ?? 0) });
    case null:
      return null;
  }
}

/**
 * Why the selected library refuses a file, and where the editor can try it instead.
 */
function uploadRefusal(library: MediaLibraryId, file: UploadInfo): string | null {
  const error = refusalOf(library, file);

  if (!error) return null;

  const other = mediaLibraries(config.media).find((id) => id !== library && !refusalOf(id, file));

  if (other)
    return `${error} ${i18n.t(($) => $.media.tryLibrary, { library: libraryLabel(other) })}`;

  return error;
}

/** A file larger than the repository library takes, which only whoever runs the site can add. */
function contactRefusal(file: UploadInfo): string {
  return i18n.t(($) => $.media.tooLargeForSite, {
    name: basename(file.name),
    size: formatSize(config.media.repo.maxFileSize),
    contact: contactName(),
  });
}

/**
 * Where a new upload goes, as the site's `uploadPath` hook names it, else where the editor put it.
 * A hook only renames, within the library and keeping the file's type.
 */
export async function uploadPath(location: MediaLocation): Promise<string> {
  if (!hooks.uploadPath) return location.path;

  const named = await hooks.uploadPath(location);
  const error =
    libraryPathError(named, mediaLibrary(config.media, location.library).extensions) ??
    (location.library === "repo"
      ? repoMediaWriteError(named, config.media.repo.extensions)
      : null) ??
    (mediaContentType(named) === mediaContentType(location.path)
      ? null
      : `"${named}" is not of the type of "${location.path}".`);

  if (error) throw new Error(`The uploadPath hook named an upload wrongly: ${error}`);

  return named;
}

/**
 * Uploads a file through the server into a repository library, or into the object store,
 * and answers with where it landed. The caller ages the library with `invalidateMedia`, once per batch.
 */
export async function uploadMedia(
  location: MediaLocation,
  file: File,
  overwrite = false,
): Promise<MediaLocation> {
  // Refused here too, so a file outside the library's bounds is not sent before being rejected.
  const refusal = uploadRefusal(location.library, { name: location.path, size: file.size });

  if (refusal) throw new Error(refusal);

  const digest = await sha256Of(file);

  if (!isTransactionalMedia(location.library)) return putIntoStore(location, file, digest);

  await putThroughServer(location, file, digest, overwrite);

  return location;
}

/**
 * An object store names the file by its content, so a key is written once and a replacement lands beside it.
 * The server answers with a URL signed for this exact file and key, or, for the dev stand-in, takes the bytes itself.
 */
async function putIntoStore(
  location: MediaLocation,
  file: File,
  sha256: string,
): Promise<MediaLocation> {
  const ticket = await call("beginUpload", { ...location, size: file.size, sha256 });
  const stored = { library: location.library, path: ticket.path };

  try {
    if (ticket.direct) await putDirect(ticket, stored.path, file);
    else await putThroughServer(stored, file, sha256);
  } catch (error) {
    // A key named by the content that is taken holds these very bytes already.
    if (!(error instanceof CmsError && error.code === "occupied")) throw error;
  }

  return stored;
}

/**
 * Sent verbatim: the terms are signed into the URL, so changing or dropping one
 * makes the store reject the request rather than accept different terms.
 */
async function putDirect(
  ticket: { url: string; headers: Record<string, string> },
  path: string,
  file: File,
): Promise<void> {
  const stored = await fetch(ticket.url, { method: "PUT", headers: ticket.headers, body: file });

  // The precondition the server signed into the URL, refused by the store. This
  // is the only report of an occupied destination on the direct path: nothing
  // checked beforehand, because the write itself is the check.
  if (stored.status === 412) {
    throw new CmsError({ code: "occupied", message: `A file already exists at "${path}".` });
  }

  if (!stored.ok) throw new Error(i18n.t(($) => $.media.uploadFailed, { status: stored.status }));
}

/**
 * Through `cmsFetch` like every other CMS call, so a refusal reads as everywhere else.
 * The SHA-256 names the Git LFS object of a tracked path before the server has seen a byte of it.
 *
 * A 413 is the host refusing the body before the CMS saw it, which only whoever
 * runs the site can get past.
 */
async function putThroughServer(
  { library, path }: MediaLocation,
  file: File,
  sha256: string,
  overwrite = false,
): Promise<void> {
  const query = new URLSearchParams({
    library,
    path,
    size: String(file.size),
    sha256,
    ...(overwrite && { overwrite: "true" }),
  });
  const url = apiUrl(`${API_UPLOAD}?${query}`);

  // The server streams the file on and keeps none of it, so only the browser can send it again.
  for (let attempt = 1; ; attempt++) {
    try {
      // A refusal sent before the whole file arrived can reach the browser as a network failure.
      await cmsFetch(ok, url, { method: "PUT", body: file }, { write: true });

      return;
    } catch (error) {
      const code = errorCode(error);

      if (code === "tooLarge") throw new Error(contactRefusal(file), { cause: error });

      const asked =
        error instanceof CmsError || error instanceof PlatformError ? error.retryAfter : 0;
      const wait = Math.max((asked ?? 0) * 1000, RETRY_BACKOFF * 2 ** (attempt - 1));
      // Failures that may pass: too many requests at once, or one that failed or did not answer.
      const passing = isTransient(error) || code === "rateLimited";

      if (!passing || attempt === UPLOAD_ATTEMPTS || wait > MAX_RETRY_WAIT) throw error;

      await sleep(wait);
    }
  }
}

/** Read in chunks, so a large file is never held whole, and without `crypto.subtle`, which insecure origins lack. */
async function sha256Of(file: File): Promise<string> {
  const hash = sha256.create();

  // A reader rather than `for await`, which Safari only supports from version 27.
  const reader = file.stream().getReader();

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    hash.update(chunk.value);
  }

  return hash.digest().toHex();
}
