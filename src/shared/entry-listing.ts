/**
 * A glob collection titled or ordered by its entries' contents takes every file read, more than
 * one request may, so the caller of `listEntries` asks for those a batch at a time.
 */
import type { EntryListing, OperationInput, OperationOutput } from "@/server/operations";
import type { StoredEntryMeta } from "@/server/storage/types";
import { FIELD_BATCH } from "@/shared/operations";
import { chunked } from "@/shared/parallel";
import { orderEntries, type CollectionManifestEntry, type EntryMeta } from "@/shared/types";

export type EntryFields = OperationOutput<"getEntryFields">[number];

/** The batches of `entries` whose fields title and order them, none where the listing already does. */
export const fieldBatches = (
  col: CollectionManifestEntry | undefined,
  entries: readonly StoredEntryMeta[],
): StoredEntryMeta[][] =>
  col?.loaderType === "glob" && (col.sort.by === "field" || col.titleField !== undefined)
    ? chunked(entries, FIELD_BATCH)
    : [];

/** `entries` titled by those of their `fields` read so far, a later one of an entry winning. */
function withTitles(
  entries: readonly StoredEntryMeta[],
  fields: readonly EntryFields[],
): StoredEntryMeta[] {
  const titles = new Map(fields.map(({ id, title }) => [id, title]));

  return entries.map((entry) => ({ ...entry, title: titles.get(entry.id) ?? entry.title }));
}

/** {@link withTitles}, ordered by the same fields. */
export function arrangeEntries(
  col: CollectionManifestEntry,
  entries: readonly StoredEntryMeta[],
  fields: readonly EntryFields[],
): StoredEntryMeta[] {
  const keys = new Map(fields.map(({ id, key }) => [id, key]));

  return orderEntries(withTitles(entries, fields), col.sort, (entry) => keys.get(entry.id));
}

/** A page of the entries `listEntries` answered with, titled as their collection says. */
export async function titledEntries(
  call: (op: "getEntryFields", input: OperationInput<"getEntryFields">) => Promise<EntryFields[]>,
  col: CollectionManifestEntry | undefined,
  { revision, entries }: EntryListing,
): Promise<EntryMeta[]> {
  if (!col?.titleField) return entries;

  const fields = await Promise.all(
    fieldBatches(col, entries).map((batch) =>
      call("getEntryFields", { collection: col.name, ids: batch.map(({ id }) => id), revision }),
    ),
  );

  return withTitles(entries, fields.flat());
}
