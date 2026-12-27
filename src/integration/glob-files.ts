import { globSync, type Dirent } from "node:fs";
import { join } from "pathe";

/** Absolute paths of the files below `cwd`, hidden ones excluded, and nothing under what `exclude` names. */
export function globFiles(cwd: string, exclude?: (entry: Dirent) => boolean): string[] {
  // withFileTypes answers "is this a directory" from the walk itself, so no match
  // costs an extra stat. A cwd that does not exist globs to nothing.
  return globSync("**/*", { cwd, withFileTypes: true, ...(exclude && { exclude }) })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
