import { slug } from "github-slugger";
import { TomlDate } from "smol-toml";
import {
  hasAllowedExtension,
  isActiveContentType,
  isLibraryFile,
  mediaContentType,
  splitExtension,
} from "@/shared/media";
import { mediaPathIssue, overlongSegment, type MediaPathIssue } from "@/shared/paths";

// Any letter, as astro's slugged ids keep them, with its marks.
const ALLOWED_SEGMENT_CHARS = /^[\p{L}\p{M}\p{N}_-]+$/u;

// Why a value is refused as a path, as stable codes: the server words them in
// English, the admin translates them.
type IdIssue = "empty" | "characters" | "nestedCharacters" | "length";
type LibraryPathIssue = MediaPathIssue | "type";
export type PathIssue = IdIssue | LibraryPathIssue | "assetName";

/**
 * Why a value is not an entry id, or null when it is one. A nested id may
 * contain forward slashes ("sub/entry"), and each segment between them must
 * contain only letters, digits, hyphens, and underscores.
 */
export function idIssue(value: string, nested = true): IdIssue | null {
  if (!value) return "empty";

  const segments = nested ? value.split("/") : [value];

  if (segments.every((segment) => ALLOWED_SEGMENT_CHARS.test(segment))) {
    return overlongSegment(value) ? "length" : null;
  }

  return nested ? "nestedCharacters" : "characters";
}

/**
 * The id astro's glob loader gives the file at `id` plus an extension, each
 * segment slugged. An id that differs from it names an entry astro does not have.
 */
export function slugId(id: string): string {
  return id
    .split("/")
    .map((segment) => slug(segment))
    .join("/");
}

/** {@link idIssue} in the server's wording, null when the value is an entry id. */
export function idError(value: string, name: string): string | null {
  switch (idIssue(value)) {
    case "empty":
      return `${name} must not be empty`;
    case null:
      return null;
    case "length":
      return `${name} is too long, shorten each name between slashes`;
    default:
      return `Invalid ${name} "${value}": each path segment must contain only letters, digits, hyphens, and underscores`;
  }
}

/** Why a path is not a file a media library admits, or null when it is one. */
export function libraryPathIssue(
  path: string,
  extensions: readonly string[] | null,
): LibraryPathIssue | null {
  return mediaPathIssue(path) ?? (isLibraryFile(path, extensions) ? null : "type");
}

/** {@link libraryPathIssue} in the server's wording, null when the path is a library file. */
export function libraryPathError(
  path: string,
  extensions: readonly string[] | null,
): string | null {
  switch (libraryPathIssue(path, extensions)) {
    case "empty":
      return "media path must not be empty";
    case "absolute":
      return `Invalid media path "${path}": must be a relative path without backslashes`;
    case "segments":
      return `Invalid media path "${path}": must not contain empty or traversing segments`;
    case "type":
      return `"${path}" is hidden or not of an allowed media type.`;
    case null:
      return null;
  }
}

/** URL delimiters cannot be passed through Astro's file import specifiers. */
export const unsupportedAssetName = (path: string): boolean =>
  path.includes("#") || path.includes("?");

/** A new file that the CMS may publish as a static asset on the site's origin. */
export const DEFAULT_UPLOADS = [
  ".avif",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
  ".aac",
  ".flac",
  ".m4a",
  ".mp3",
  ".ogg",
  ".wav",
  ".mp4",
  ".mov",
  ".webm",
  ".vtt",
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".csv",
  ".txt",
  ".zip",
  ".woff",
  ".woff2",
];

/**
 * Why the repository library refuses to write a file at `path`. A rename of `from` publishes
 * no new bytes, so it keeps the file's type, which may be one no new file may have, such as SVG.
 */
export function repoMediaWriteIssue(
  path: string,
  extensions: readonly string[] | null = null,
  from?: string,
): "assetName" | "length" | "type" | null {
  if (unsupportedAssetName(path)) return "assetName";

  // Only for new files, so that one already there stays readable.
  if (overlongSegment(path)) return "length";

  const extension = (name: string) => splitExtension(name)[1].toLowerCase();

  if (from !== undefined && extension(from) === extension(path)) return null;

  if (
    (from !== undefined && mediaContentType(from) !== mediaContentType(path)) ||
    !hasAllowedExtension(path, extensions ?? DEFAULT_UPLOADS) ||
    isActiveContentType(mediaContentType(path))
  ) {
    return "type";
  }

  return null;
}

export function repoMediaWriteError(
  path: string,
  extensions: readonly string[] | null = null,
  from?: string,
): string | null {
  switch (repoMediaWriteIssue(path, extensions, from)) {
    case "assetName":
      return "Remove # and ? from the file or folder name.";
    case "length":
      return "The file or folder name is too long.";
    case "type":
      return "This file type cannot be uploaded to the site's own media library.";
    case null:
      return null;
  }
}

/** Normalize YAML spacing and short offsets before parsing in the written time zone. */
export function contentDate(value: string, allowTime = false): TomlDate | undefined {
  const text = value.trim().replace(/[ \t]+/g, " ");
  const normalized = text.includes(":")
    ? text
        .replace(/ [Zz]$/, "Z")
        .replace(
          / ?([+-]\d{2})(?::?(\d{2}))?$/,
          (_, hour: string, minute = "00") => `${hour}:${minute}`,
        )
    : text;
  const date = new TomlDate(normalized);

  if (date.isTime()) return allowTime ? date : undefined;

  // Date rolls impossible days into the next month.
  return date.isValid() && date.toISOString().startsWith(text.slice(0, 10)) ? date : undefined;
}

/** Whether astro reads a text as a date, in any spelling `Date` takes, though an ISO one has to name a real day. */
export const isDateText = (value: string): boolean =>
  !!contentDate(value) ||
  (!/^\s*\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value)));
