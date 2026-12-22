/**
 * The content a reference scan reads. What it references is parsed in the admin, see
 * `shared/mentions`, the server only passing over texts which cannot mention what is looked for.
 */
import { basename } from "pathe";
import { client as config } from "virtual:astronaut-cms/server";
import type { ScannedText, Target } from "@/shared/references";
import type { EntryReader, StoredEntryMeta } from "@/server/storage/types";
import { mentionTest } from "@/shared/mention-filter";

/** A file to read, a source collection's having no format. */
type ScanSource = Pick<StoredEntryMeta, "collection" | "id" | "path"> &
  Partial<Pick<StoredEntryMeta, "format" | "blob">>;

/** Every source collection's file, which holds no entries. */
export const sourceFiles = (): ScanSource[] =>
  Object.values(config.collections).flatMap(({ name, loaderType, loaderFileName: path }) =>
    loaderType === "source" && path ? [{ collection: name, id: basename(path), path }] : [],
  );

/** Every entry of every collection, in one order for as long as the reader's revision stands. */
export async function listAll(reader: EntryReader): Promise<StoredEntryMeta[]> {
  const listings = await Promise.all(
    Object.values(config.collections).map((col) => reader.listEntries(col.name)),
  );

  return listings.flat();
}

/**
 * The files holding a batch of entries and source files, as `reader` sees them, only those which
 * may mention one of `targets` where given.
 */
export async function scanTexts(
  reader: EntryReader,
  batch: readonly ScanSource[],
  targets?: readonly Target[],
): Promise<ScannedText[]> {
  // By path, since a file collection's entries share one.
  const files = [...Map.groupBy(batch, ({ path }) => path)];
  const texts = await reader.readTexts(files.map(([path]) => path));
  const mayMention = targets && mentionTest(targets);

  return files.flatMap(([path, held], index) => {
    const text = texts[index];

    if (text === undefined || (mayMention && !mayMention(text))) return [];

    const entries = held.map(({ collection, id, format }) => ({ collection, id, format }));

    return [{ path, blob: held[0]?.blob, text, entries }];
  });
}
