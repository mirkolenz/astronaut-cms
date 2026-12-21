import { slug } from "github-slugger";
import { TomlDate } from "smol-toml";
import { isLibraryFile } from "@/shared/media";

// Any letter, as astro's slugged ids keep them, with its marks.
const ALLOWED_SEGMENT_CHARS = /^[\p{L}\p{M}\p{N}_-]+$/u;

// Why a value is refused as a path, as stable codes: the server words them in
// English, the admin translates them.
type IdIssue = "empty" | "characters" | "nestedCharacters";
type MediaPathIssue = "empty" | "absolute" | "segments";
type LibraryPathIssue = MediaPathIssue | "type";
export type PathIssue = IdIssue | LibraryPathIssue;

/**
 * Why a value is not an entry id, or null when it is one. A nested id may
 * contain forward slashes ("sub/entry"), and each segment between them must
 * contain only letters, digits, hyphens, and underscores.
 */
export function idIssue(value: string, nested = true): IdIssue | null {
  if (!value) return "empty";

  const segments = nested ? value.split("/") : [value];

  if (segments.every((segment) => ALLOWED_SEGMENT_CHARS.test(segment))) return null;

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
    default:
      return `Invalid ${name} "${value}": each path segment must contain only letters, digits, hyphens, and underscores`;
  }
}

/**
 * Why a value is not a media library path, or null when it is one. Unlike an
 * entry id, a file name carries an extension and often a dot or a space, so
 * this is a rejection list rather than an allowlist: no absolute path, no
 * traversal, no backslash or control character, no empty segment.
 */
export function mediaPathIssue(value: string): MediaPathIssue | null {
  if (!value) return "empty";

  if (value.startsWith("/") || /\\|\p{Cc}/u.test(value)) return "absolute";

  if (value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "segments";
  }

  return null;
}

/**
 * Why a value is not a media library path, or null when it is one. It runs in
 * the admin before a write and again in the media route before a key is built from it.
 */
export function mediaPathError(value: string, name = "media path"): string | null {
  switch (mediaPathIssue(value)) {
    case "empty":
      return `${name} must not be empty`;
    case "absolute":
      return `Invalid ${name} "${value}": must be a relative path without backslashes`;
    case "segments":
      return `Invalid ${name} "${value}": must not contain empty or traversing segments`;
    case null:
      return null;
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
  return libraryPathIssue(path, extensions) === "type"
    ? `"${path}" is hidden or not of an allowed media type.`
    : mediaPathError(path);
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
