import { BoundedCache } from "@/shared/coalesce";
import { memoized, weakMemo } from "@/shared/memo";
import type { EntryContent } from "@/shared/types";
import { BLOB_BATCH, chunked } from "@/server/parallel";
import type { EntryReader, StoredEntryMeta } from "@/server/storage/types";

/**
 * What `derive` makes of each entry, kept per instance by the contents it was read from, so only
 * unseen contents are read, a batch at a time.
 */
export function entryMemo<T extends object>(
  derive: (
    entry: StoredEntryMeta,
    content: EntryContent | undefined,
    reader: EntryReader,
  ) => T | Promise<T>,
): (reader: EntryReader, entries: readonly StoredEntryMeta[]) => Promise<T[]> {
  // Only results are kept for later requests, so none waits on or fails with another's load.
  const cache = new BoundedCache<T>(20_000);
  // A reader serves one request, whose callers share what is on its way.
  const loading = weakMemo((_reader: EntryReader) => new Map<string, Promise<T>>());

  return async (reader, entries) => {
    const results: T[] = [];

    // One batch after another, so only one batch of contents is held at once.
    for (const batch of chunked(entries, BLOB_BATCH)) {
      const unread: StoredEntryMeta[] = [];
      // Read once the loop below has collected what no load is on its way for.
      const contents = Promise.resolve().then(() =>
        unread.length > 0 ? reader.readEntries(unread) : [],
      );
      const derived = batch.map((entry) => {
        const load = () => {
          const index = unread.push(entry) - 1;

          return contents.then((read) => derive(entry, read[index], reader));
        };

        if (!entry.blob) return load();

        const key = [entry.collection, entry.id, entry.path, entry.blob].join("\0");

        return memoized(loading(reader), key, async () => {
          const value = cache.get(key) ?? (await load());

          cache.set(key, value);

          return value;
        });
      });

      results.push(...(await Promise.all(derived)));
    }

    return results;
  };
}
