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

/** `entries` titled and ordered by those of their `fields` read so far, a later one of an entry winning. */
export function arrangeEntries(
  col: CollectionManifestEntry,
  entries: readonly StoredEntryMeta[],
  fields: readonly EntryFields[],
): EntryMeta[] {
  const byId = new Map(fields.map((field) => [field.id, field]));

  return orderEntries(
    entries.map((entry) => ({ ...entry, title: byId.get(entry.id)?.title ?? entry.title })),
    col.sort,
    (entry) => byId.get(entry.id)?.key,
  );
}

/** The entries `listEntries` answered with, titled and ordered as their collection says. */
export async function titledEntries(
  call: (op: "getEntryFields", input: OperationInput<"getEntryFields">) => Promise<EntryFields[]>,
  col: CollectionManifestEntry | undefined,
  { revision, entries }: EntryListing,
): Promise<EntryMeta[]> {
  const batches = fieldBatches(col, entries);

  if (!col || batches.length === 0) return entries;

  const fields = await Promise.all(
    batches.map((batch) =>
      call("getEntryFields", { collection: col.name, ids: batch.map(({ id }) => id), revision }),
    ),
  );

  return arrangeEntries(col, entries, fields.flat());
}
