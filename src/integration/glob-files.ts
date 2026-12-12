import { globSync, type Dirent } from "node:fs";
import { join } from "pathe";

/** Absolute paths of the files matching `patterns`, directories excluded, and nothing under what `exclude` names. */
export function globFiles(
  cwd: string,
  patterns: string | string[],
  exclude?: (entry: Dirent) => boolean,
): string[] {
  if (patterns.length === 0) return [];

  // withFileTypes answers "is this a directory" from the walk itself, so no match
  // costs an extra stat. A cwd that does not exist globs to nothing.
  return globSync(patterns, { cwd, withFileTypes: true, ...(exclude && { exclude }) })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
