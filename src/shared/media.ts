import mime from "mime/lite";
import { dirname, extname, join, relative } from "pathe";
import { mediaPathIssue, stripMediaPrefix, uniqueName } from "@/shared/paths";
import { isAbsoluteUrl, joinUrl, trimSlashes } from "@/shared/url";
import type { ResolvedImageOptimization } from "@/integration/types";
import type { CmsCall } from "@/server/operations";
import type { MediaFile } from "@/shared/types";

/**
 * How the media libraries are addressed: the repository library and an optional object store.
 * Content stores a reference naming the library by its shape, a project path for the repository
 * and the public URL for the store, which astro itself resolves, so a reference needs nothing of the CMS.
 */

export const S3_ACCESS_KEY_ID_ENV = "ASTRONAUT_CMS_S3_ACCESS_KEY_ID";
export const S3_SECRET_ACCESS_KEY_ENV = "ASTRONAUT_CMS_S3_SECRET_ACCESS_KEY";
export const S3_SESSION_TOKEN_ENV = "ASTRONAUT_CMS_S3_SESSION_TOKEN";

export type MediaLibraryId = "repo" | "s3";

/** One file of one library, which is what identifies it across both. */
export interface MediaLocation {
  library: MediaLibraryId;
  path: string;
}

/** Bounds on a file's size in bytes. */
export interface SizeLimits {
  /** Null where there is no minimum. */
  minFileSize: number | null;
  maxFileSize: number;
}

/** What decides which files a library takes, and how an image is reshaped on the way in. */
export interface ClientLibrary extends SizeLimits {
  /** Overrides the admin's translated name for the library. */
  label: string | null;
  /** Extensions the library lists and accepts, already lower-cased, or null for any file. */
  extensions: string[] | null;
  /** How to reshape an image before uploading it here, or null when uploads go untouched. */
  imageOptimization: ResolvedImageOptimization | null;
  /** Project-relative directory of the library's bytes, without slashes at either end, absent for a store. */
  directory?: string;
}

/** A library whose bytes are files of the project, as the storage backends serve one. */
type RepoLibrary = ClientLibrary & { directory: string };

/** What the admin bundle may know of the object store: never an endpoint, a bucket or a credential. */
export interface ClientS3Library extends ClientLibrary {
  /** The base the library's keys are publicly served under. */
  publicUrl: string;
  /** `astro dev` only: the directory holding the bytes instead of the store, while references keep the store's URL format. */
  directory?: string;
}

/** Both libraries as the admin, the site and the server read them. */
export interface ClientMediaConfig {
  repo: RepoLibrary;
  /** Null when no object store is configured. */
  s3: ClientS3Library | null;
}

/** What spelling and reading a reference needs, and all the site's asset resolver is handed. */
export interface MediaRefConfig {
  repo: Pick<RepoLibrary, "directory">;
  s3: Pick<ClientS3Library, "publicUrl" | "directory"> | null;
}

/** The libraries this site has, the repository first. */
export function mediaLibraries(media: ClientMediaConfig): MediaLibraryId[] {
  return media.s3 ? ["repo", "s3"] : ["repo"];
}

/** A library this site has, as a route or a caller names it, or null. */
export function parseMediaLibrary(media: ClientMediaConfig, value: unknown): MediaLibraryId | null {
  return mediaLibraries(media).find((id) => id === value) ?? null;
}

/** The object store, which throws for a site that does not have one. */
export function s3Library<T extends MediaRefConfig["s3"]>(media: { s3: T }): NonNullable<T> {
  if (!media.s3) throw new Error("No object-store media library is configured.");

  return media.s3;
}

/** A library's own config, which throws for an object store the site does not have. */
export function mediaLibrary(media: ClientMediaConfig, library: MediaLibraryId): ClientLibrary {
  return library === "repo" ? media.repo : s3Library(media);
}

/** Every directory of the project a library keeps its bytes in. */
export function libraryDirectories({ repo, s3 }: MediaRefConfig): string[] {
  return s3?.directory == null ? [repo.directory] : [repo.directory, s3.directory];
}

/** Whether a media write joins the pending changeset, as the repository's does, an object store being live, its dev copy included. */
export const isTransactionalMedia = (library: MediaLibraryId): boolean => library === "repo";

const SIZE_UNITS = ["B", "KB", "MB", "GB"];

/** A size in English for the server's and the command line's messages, the admin formats its own with `formatSize`. */
export function formatBytes(bytes: number): string {
  const power = Math.min(Math.max(Math.floor(Math.log2(bytes) / 10), 0), SIZE_UNITS.length - 1);

  return `${Math.round((bytes / 1024 ** power) * 10) / 10} ${SIZE_UNITS[power]}`;
}

/** A file name the repository media library admits, since `#` and `?` cannot be addressed in a path. */
export const repoAssetName = (name: string): string =>
  name.replaceAll(/[#?]/g, "-").normalize("NFC");

/** Why a library refuses a file, as a stable code the admin translates. */
type FileIssue = "type" | "tooLarge" | "tooSmall";

/** Why a file of `size` bytes is refused by a library, or null when it fits. */
function sizeIssue(size: number, limits: SizeLimits): Exclude<FileIssue, "type"> | null {
  if (size > limits.maxFileSize) return "tooLarge";

  if (limits.minFileSize != null && size < limits.minFileSize) return "tooSmall";

  return null;
}

/** The server's wording of a size refusal. */
export function sizeLimitError(size: number, limits: SizeLimits): string | null {
  switch (sizeIssue(size, limits)) {
    case "tooLarge":
      return `File is larger than the ${formatBytes(limits.maxFileSize)} limit for this media library.`;
    case "tooSmall":
      return `File is smaller than the ${formatBytes(limits.minFileSize ?? 0)} minimum for this media library.`;
    default:
      return null;
  }
}

/** Why a library refuses a file, by its type or its size, or null when it takes it. */
export function libraryIssue(library: ClientLibrary, name: string, size: number): FileIssue | null {
  return isLibraryFile(name, library.extensions) ? sizeIssue(size, library) : "type";
}

/** Why a repository-only image field refuses an object-store file. */
export const repoOnlyRefusal = (value: string): string =>
  `"${value}" is an object-store file, but this field only takes repository files. Use libraryImage(image) for a collection or image() for a component to accept both.`;

/** A segment starting with a dot, other than a `.` or `..` a relative path walks. */
const isHidden = (segment: string): boolean =>
  segment.startsWith(".") && segment !== "." && segment !== "..";

/**
 * Hidden paths are never library files.
 * A null extension list allows all file types.
 */
export function isLibraryFile(path: string, extensions: readonly string[] | null): boolean {
  if (path.split("/").some(isHidden)) return false;

  return extensions == null || hasAllowedExtension(path, extensions);
}

/** Whether a library takes the file at `path`, see {@link isLibraryFile}. */
export const libraryAdmits = (
  media: ClientMediaConfig,
  { library, path }: MediaLocation,
): boolean => isLibraryFile(path, mediaLibrary(media, library).extensions);

/** Whether a path ends in one of `extensions`, which the config has lower-cased already, so only the path is lowered. */
export function hasAllowedExtension(path: string, extensions: readonly string[]): boolean {
  // Without its content hash, which would split an extension such as `.tar.gz`.
  const [stem, ext] = splitExtension(path);
  const lower = (stem.replace(CONTENT_HASH, "") + ext).toLowerCase();

  // A hash at the end leaves no extension, whatever comes before it.
  return ext !== "" && extensions.some((allowed) => lower.endsWith(allowed));
}

/** Each segment encoded, since a key may hold a space or `#`, for the public URL and an S3 `CopySource`. */
export const encodeKeyPath = (path: string): string =>
  trimSlashes(path).split("/").map(encodeURIComponent).join("/");

/** How a reference to the libraries reads, wherever one has to be explained. */
export function describeMediaRef(media: MediaRefConfig): string {
  const repo = `a path under the media directory ("/${media.repo.directory}/...")`;

  return media.s3 ? `${repo} or a URL under "${media.s3.publicUrl}/"` : repo;
}

/** Below the CMS root, what holds the thumbnails a build made. */
export const THUMBNAILS_PATH = "/thumbnails";

/** Where the thumbnail called `name` is served below the CMS root. */
export const thumbnailPath = (name: string): string => `${THUMBNAILS_PATH}/${name}.webp`;

/** The string content stores for a library file. Inverse of {@link mediaPath}. */
export function mediaRef({ library, path }: MediaLocation, media: MediaRefConfig): string {
  if (library === "s3") return remoteMediaUrl(path, s3Library(media).publicUrl);

  return `/${media.repo.directory}/${trimSlashes(path)}`;
}

/**
 * The library file an asset reference names, or null when it addresses no media library.
 * `base` is the content file a relative reference is written in, which only a repository reference is rebased by.
 */
export function mediaPath(ref: string, media: MediaRefConfig, base?: string): MediaLocation | null {
  if (isAbsoluteUrl(ref)) {
    const key = media.s3 && publicKey(ref, media.s3.publicUrl);

    return key ? { library: "s3", path: key } : null;
  }

  // Normalized as astro resolves the file, so `/src/assets/./a.png` is `a.png` and `/src/assets/../a.png` none.
  const project = join(base && !ref.startsWith("/") ? dirname(join("/", base)) : "/", ref);
  const path = stripMediaPrefix(project.slice(1), media.repo.directory);

  return path ? { library: "repo", path } : null;
}

/**
 * The root-absolute project path of a library file whose bytes are in the
 * project, or null for a store's. The exact spelling is needed for imports.
 */
export function libraryFile(
  { library, path }: MediaLocation,
  media: MediaRefConfig,
): string | null {
  const directory = library === "repo" ? media.repo.directory : media.s3?.directory;

  return directory == null ? null : join("/", directory, path);
}

/** The key a URL under the public base serves. Inverse of {@link remoteMediaUrl}. */
function publicKey(url: string, publicUrl: string): string | null {
  const location = URL.parse(url);
  const base = URL.parse(`${publicUrl}/`);

  if (
    !location ||
    !base ||
    location.origin !== base.origin ||
    !location.pathname.startsWith(base.pathname)
  ) {
    return null;
  }

  try {
    // Segment by segment, as `remoteMediaUrl` encodes them, so an encoded `/` names no other key.
    const segments = location.pathname
      .slice(base.pathname.length)
      .split("/")
      .map(decodeURIComponent);
    const key = segments.join("/");

    return segments.some((segment) => segment.includes("/")) || mediaPathIssue(key) ? null : key;
  } catch {
    return null;
  }
}

/**
 * How a markdown image names a library file: relative to the entry for the
 * repository library, as astro resolves one, and as its reference otherwise.
 * {@link mediaPath} reads both back as the library file, so the reference stays
 * tracked.
 */
export function markdownImageUrl(
  location: MediaLocation,
  media: MediaRefConfig,
  contentFile: string | undefined,
): string {
  const ref = mediaRef(location, media);

  return location.library === "repo" && contentFile
    ? relative(dirname(contentFile), ref.slice(1))
    : ref;
}

/** Hex digits of the SHA-256 an object-store file's name carries, enough that two files of one name never share them. */
const CONTENT_HASH_LENGTH = 16;

const CONTENT_HASH = new RegExp(`\\.([0-9a-f]{${CONTENT_HASH_LENGTH}})$`);

/** A path without its extension, and the extension with its dot, which a content hash is not. */
export function splitExtension(path: string): [stem: string, ext: string] {
  const last = extname(path);
  // What trails a name without an extension belongs to its stem.
  const ext = CONTENT_HASH.test(last) ? "" : last;

  return [path.slice(0, path.length - ext.length), ext];
}

/** The content hash an object-store file's name carries before its extension, null for a name without one. */
export function contentHashOf(path: string): string | null {
  return CONTENT_HASH.exec(splitExtension(path)[0])?.[1] ?? null;
}

/**
 * Where an object store keeps the bytes whose SHA-256 is `sha256`: the name with its content hash
 * before the extension, replacing any it had, so a key never comes to hold other bytes.
 */
export function hashedMediaPath(path: string, sha256: string): string {
  const [stem, ext] = splitExtension(path);

  return `${stem.replace(CONTENT_HASH, "")}.${sha256.slice(0, CONTENT_HASH_LENGTH)}${ext}`;
}

/** A library path nothing occupies yet, numbering the name until it is free, for an upload nobody can ask. */
export function uniqueMediaPath(path: string, taken: Pick<ReadonlySet<string>, "has">): string {
  const [name, ext] = splitExtension(path);

  return uniqueName(name, (stem) => taken.has(`${stem}${ext}`)) + ext;
}

/** A bucket on a store's S3 API, addressed path-style. */
export interface S3Target {
  /** Origin of the API. */
  origin: string;
  bucket: string;
  region: string;
}

/**
 * Why a library served from `origin` is refused, or nothing when it is not. Uploads are attacker-influenced
 * bytes and some default types (SVG) run as documents, so the library has to be served from another origin.
 */
export function mediaOriginError(publicUrl: string, origin: string): string | undefined {
  if (new URL(publicUrl).origin !== origin) return undefined;

  return `media: 'publicUrl' (${publicUrl}) must not share an origin with the admin (${origin}). Uploaded files would be same-origin content in the admin, so serve the library from its own host, e.g. a separate CDN subdomain.`;
}

/** The public URL a library path is served under by a remote backend. */
export function remoteMediaUrl(path: string, publicUrl: string): string {
  return joinUrl(publicUrl, encodeKeyPath(path));
}

/**
 * The content type a file is stored with, decided from its extension rather than by the uploader,
 * since the store serves back whatever it is given. An unknown extension is a generic download.
 */
export function mediaContentType(path: string): string {
  return mime.getType(path) ?? "application/octet-stream";
}

/** Whether a browser would run this type as a document: HTML and every XML dialect, SVG included. */
export function isActiveContentType(type: string): boolean {
  return (
    type === "text/html" ||
    type === "text/css" ||
    type === "text/javascript" ||
    type === "application/javascript" ||
    type === "application/wasm" ||
    type.endsWith("/xml") ||
    type.endsWith("+xml")
  );
}

/** How the admin previews a library file. */
export type MediaKind = "image" | "video" | "audio" | "file";

/** The kind a file is previewed as, read off the content type it is stored and served with. */
export function mediaKind(path: string): MediaKind {
  const [type] = mediaContentType(path).split("/");

  return type === "image" || type === "video" || type === "audio" ? type : "file";
}

/** The type served from the CMS's own origin: only what the admin previews keeps its type, the rest is opaque bytes. */
export function servedContentType(path: string): string {
  return mediaKind(path) === "file" ? "application/octet-stream" : mediaContentType(path);
}

/** `files` of one library with the sizes their listing left out. */
export async function withSizes<T extends Pick<MediaFile, "path" | "size">>(
  call: CmsCall,
  library: MediaLibraryId,
  files: readonly T[],
): Promise<T[]> {
  const paths = files.flatMap(({ path, size }) => (size === undefined ? [path] : []));

  if (paths.length === 0) return [...files];

  const sizes = await call("getMediaSizes", { library, paths });

  return files.map((file) => ({ ...file, size: file.size ?? sizes[file.path] }));
}
