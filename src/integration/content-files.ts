import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "pathe";
import { globFiles } from "@/integration/glob-files";
import { parseContent, parseMultiEntryFile } from "@/shared/content-parser";
import { getFileExtension } from "@/shared/paths";
import { validateBody, type BodyValidation } from "@/shared/body-validation";
import type { ComponentSchemaMap } from "@/shared/field-schema";
import {
  asEntryFormat,
  globEntry,
  globRoots,
  isDataFormat,
  type CollectionManifest,
  type CollectionManifestEntry,
  type GlobEntry,
} from "@/shared/types";

/**
 * One entry as it is on disk, parsed and its body walked once for the check
 * that refuses what the admin could not save.
 */
export interface ContentEntry {
  collection: CollectionManifestEntry;
  /** Project-relative path of the file holding the entry. */
  file: string;
  /** Where in the file the data sits: its frontmatter, or an entry of a file collection. */
  scope: string;
  data: Record<string, unknown>;
  /** The walked body, or null for an entry of a file collection, which has none. */
  body: BodyValidation | null;
}

type LoadedFile = Pick<GlobEntry, "path" | "format">;

/**
 * The files a glob collection's loader loads in a
 * format the CMS reads, exactly the ones the storage listing reports. Only the
 * static prefix of each pattern is walked, and no dot directory, whose files
 * astro never loads.
 */
function loadedFiles(rootDir: string, collection: CollectionManifestEntry): LoadedFile[] {
  return globRoots(collection)
    .flatMap(({ path, file }) =>
      file
        ? [path].filter((literal) => existsSync(join(rootDir, literal)))
        : globFiles(join(rootDir, path), "**/*").map((found) => relative(rootDir, found)),
    )
    .flatMap((path) => globEntry(collection, path) ?? []);
}

/** Every entry of every collection, each file read and each body walked once. */
export function contentEntries(
  rootDir: string,
  collections: CollectionManifest,
  components: ComponentSchemaMap,
): ContentEntry[] {
  const entries: ContentEntry[] = [];

  for (const collection of Object.values(collections)) {
    // A file collection names a literal path, which may contain glob characters.
    const isFile = collection.loaderType === "file";
    const files = isFile
      ? [collection.loaderFileName ?? []].flat().flatMap((path) => {
          const format = asEntryFormat(getFileExtension(path));

          return format && existsSync(join(rootDir, path)) ? [{ format, path }] : [];
        })
      : loadedFiles(rootDir, collection);

    for (const { path: file, format } of files) {
      const raw = readFileSync(join(rootDir, file), "utf-8");

      // A file collection holds many entries in one file and has no body, so each
      // is named by its id.
      if (isFile && isDataFormat(format)) {
        for (const [id, data] of parseMultiEntryFile(raw, format).entries) {
          entries.push({ collection, file, scope: `entry "${id}"`, data, body: null });
        }

        continue;
      }

      const { data, body } = parseContent(raw, format);

      entries.push({
        collection,
        file,
        scope: "frontmatter",
        data,
        body: validateBody(body, format, components),
      });
    }
  }

  return entries;
}
