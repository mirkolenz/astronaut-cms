/**
 * Path shapes both sides of the CMS have to agree on: the storage backends build
 * them, the admin reads them back off a changeset.
 */
import { extname, join, relative } from "pathe";

export type MediaPathIssue = "empty" | "absolute" | "segments";

// Most file systems take 255 bytes per name, and an entry's id still needs its extension.
const MAX_SEGMENT_BYTES = 240;

const encoder = new TextEncoder();

/** Whether a segment of a path is too long to be a file or folder name. */
export const overlongSegment = (value: string): boolean =>
  value.split("/").some((segment) => encoder.encode(segment).length > MAX_SEGMENT_BYTES);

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

/** The extension of a file name or path, without its dot. */
export const getFileExtension = (fileName: string): string => extname(fileName).slice(1);

/** The project-relative path joining `parts`, the project root spelled `""` rather than `"."`. */
export function projectPath(...parts: string[]): string {
  const path = join(...parts);

  return path === "." ? "" : path;
}

/** Whether the project-relative `path` is `dir` or lies below it, `""` being the project root. */
export const isWithinDir = (path: string, dir: string): boolean =>
  dir === "" || path === dir || path.startsWith(`${dir}/`);

/** The library-relative form of a repository path, or null when it is not below the library. */
export function stripMediaPrefix(path: string, mediaDirectory: string): string | null {
  const rel = relative(mediaDirectory, path);

  return rel === "" || rel === ".." || rel.startsWith("../") ? null : rel;
}

/** `name`, or the first of `name-2`, `name-3` and so on that is not taken. */
export function uniqueName(name: string, taken: (candidate: string) => boolean): string {
  let candidate = name;

  for (let count = 2; taken(candidate); count++) candidate = `${name}-${count}`;

  return candidate;
}
