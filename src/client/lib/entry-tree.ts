import { entryPath } from "@/client/lib/collections";
import { compareIds, DEFAULT_SORT } from "@/shared/types";

interface DirectoryListing<T> {
  folders: PathSegment[];
  files: T[];
}

interface PathSegment {
  name: string;
  path: string;
}

/** The directory containing `id` ("" when the id sits at the collection root). */
export function parentDir(id: string): string {
  const slash = id.lastIndexOf("/");

  return slash === -1 ? "" : id.slice(0, slash);
}

/** The `dir` search parameter of a browsed folder, which is left out for the root. */
export function validateDirSearch(search: Record<string, unknown>): { dir?: string } {
  return typeof search.dir === "string" && search.dir ? { dir: search.dir } : {};
}

/** Where an entry is edited, which without a path below its collection is the collection itself. */
export const entryLink = (collection: string, entry: string) =>
  entryPath(collection, entry)
    ? ({ to: "/collections/$collection/$", params: { collection, entry } } as const)
    : ({ to: "/collections/$collection", params: { collection } } as const);

/** The search of the folder an entry is in, which leads back to it. */
export const folderSearch = (id: string): { dir?: string } =>
  validateDirSearch({ dir: parentDir(id) });

/** Cumulative segments of a directory path, each carrying its full path for linking. */
export function dirSegments(dir: string): PathSegment[] {
  if (!dir) return [];

  let path = "";

  return dir.split("/").map((name) => {
    path = path ? `${path}/${name}` : name;

    return { name, path };
  });
}

/**
 * Splits items into the immediate subfolders and the ones directly under `dir`
 * (a slash-joined prefix, "" being the root). Deeply nested items surface as
 * folders so the user drills down one level at a time instead of facing one flat
 * list. `key` is the slash-joined path to group by: an entry id in a collection,
 * a library path in the media browser. `compare` orders the folders by name,
 * while the items keep the order of the listing, which the server already sorted.
 */
export function listDirectory<T>(
  items: T[],
  dir: string,
  key: (item: T) => string,
  compare: (a: string, b: string) => number = compareIds(DEFAULT_SORT),
): DirectoryListing<T> {
  const prefix = dir ? `${dir}/` : "";
  const folders = new Set<string>();
  const files: T[] = [];

  for (const item of items) {
    if (!key(item).startsWith(prefix)) continue;

    const rest = key(item).slice(prefix.length);
    const slash = rest.indexOf("/");

    if (slash === -1) {
      files.push(item);
    } else {
      folders.add(rest.slice(0, slash));
    }
  }

  return {
    folders: [...folders].sort(compare).map((name) => ({ name, path: `${prefix}${name}` })),
    files,
  };
}
