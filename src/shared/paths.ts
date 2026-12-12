/**
 * Path shapes both sides of the CMS have to agree on: the storage backends build
 * them, the admin reads them back off a changeset.
 */
import { extname, join, relative } from "pathe";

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
