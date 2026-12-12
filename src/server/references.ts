/**
 * What reaches which library file and which entry, declared by a schema or, for
 * a library file, mentioned in prose, which blocks a deletion but no rename updates.
 */
import { client as config, components } from "virtual:astronaut-cms/server";
import { libraryAdmits, mediaPath } from "@/shared/media";
import { validateBody } from "@/shared/body-validation";
import { dataLeaves } from "@/shared/resolvable-leaves";
import { declaredAssets } from "@/shared/entry-assets";
import { BoundedCache, Queued } from "@/shared/coalesce";
import type { CollectionManifestEntry, EntryContent, EntryMeta } from "@/shared/types";
import { targetKey, type Reference, type ReferenceIndex, type Target } from "@/shared/references";
import type { EntryReader, StoredEntryMeta } from "@/server/storage/types";
import { inParallel } from "@/server/parallel";

/** A reference as one entry holds it, before it is filed under its target. */
interface Mention {
  target: Target;
  where: string;
  declared: boolean;
}

/** An entry and everything it references. */
export interface ScannedEntry {
  entry: EntryMeta;
  mentions: Mention[];
}

/**
 * Paths and object-store URLs a body mentions with no schema to declare them,
 * percent-decoded as a URL spells them. Only a match under a library counts,
 * with an extension that library admits, so ordinary prose cannot produce one.
 * Bounded as well to a path-sized run: the leading class contains `.` too, so an
 * unbounded one backtracks quadratically over a long stretch of dots.
 */
function* textualPaths(body: string): Generator<string> {
  for (const [match] of body.matchAll(/(?:https?:)?[\p{L}\p{N}_@.%/-]{1,200}\.[\p{L}\p{N}]+/gu)) {
    try {
      yield decodeURI(match);
    } catch {
      yield match;
    }
  }
}

/** Everything one entry references, each target once with the strongest evidence for it. */
export function entryMentions(col: CollectionManifestEntry, entry: EntryContent): Mention[] {
  const body = validateBody(entry.body, entry.format, components);
  const leaves = [...dataLeaves(col.schema, entry.data), ...body.leaves];
  const mentions: Mention[] = leaves.flatMap((leaf) =>
    leaf.kind === "reference" && leaf.collection
      ? [
          {
            target: { collection: leaf.collection, id: leaf.value },
            where: leaf.path,
            declared: true,
          },
        ]
      : [],
  );
  // Keyed by the library file a value resolves to, so a file is not counted
  // again when the body also mentions it, however it is spelled.
  const seen = new Set<string>();

  for (const { leaf, location } of declaredAssets(leaves, body.images, config.media, entry.path)) {
    if (!location) continue;

    seen.add(targetKey(location));
    mentions.push({ target: location, where: leaf.path, declared: true });
  }

  for (const value of textualPaths(entry.body)) {
    const location = mediaPath(value, config.media, entry.path);

    if (!location || seen.has(targetKey(location)) || !libraryAdmits(config.media, location)) {
      continue;
    }

    seen.add(targetKey(location));
    mentions.push({ target: location, where: "body", declared: false });
  }

  return mentions;
}

/** Each entry's mentions by the contents they were read from, so a scan reads only what changed. */
const memo = new BoundedCache<Mention[]>(20_000);

async function mentionsOf(
  reader: EntryReader,
  col: CollectionManifestEntry,
  entry: StoredEntryMeta,
): Promise<Mention[]> {
  const key = entry.blob && `${entry.collection}\0${entry.id}\0${entry.path}\0${entry.blob}`;
  const cached = key && memo.get(key);

  if (cached) return cached;

  const mentions = entryMentions(col, await reader.readEntry(entry));

  if (key) memo.set(key, mentions);

  return mentions;
}

/** Scans of each branch, one at a time, see {@link Queued}. */
const scans = new Queued<ScannedEntry[]>();

/**
 * Every entry of every collection with what it references, reading only contents not seen before.
 * Scans of one `branch` run one at a time, and a failed read fails the whole scan.
 */
export function scanEntries(reader: EntryReader, branch: string): Promise<ScannedEntry[]> {
  return scans.run(branch, async () => {
    const listings = await Promise.all(
      Object.values(config.collections).map(async (col) =>
        (await reader.listEntries(col.name)).map((entry) => ({ col, entry })),
      ),
    );

    return inParallel(listings.flat(), async ({ col, entry }) => ({
      entry,
      mentions: await mentionsOf(reader, col, entry),
    }));
  });
}

/**
 * The scanned entries filed under the targets they reach. The published scan
 * adds only the references to targets `isLive` admits, those a change outside
 * the changeset reaches, and marks them, so the live site's use of such a file
 * is what an action on it is checked against.
 */
export function referenceIndex(
  draft: readonly ScannedEntry[],
  published: readonly ScannedEntry[],
  isLive: (target: Target) => boolean,
): ReferenceIndex {
  const index: ReferenceIndex = {};
  const file = ({ entry, mentions }: ScannedEntry, live: boolean): void => {
    for (const { target, where, declared } of mentions) {
      if (live && !isLive(target)) continue;

      const key = targetKey(target);
      const reference: Reference = {
        collection: entry.collection,
        entryId: entry.id,
        where,
        declared,
        ...(live && { live: true as const }),
      };
      const indexed = index[key];

      if (!indexed) {
        index[key] = { ...target, references: [reference] };

        continue;
      }

      const same = indexed.references.find(
        (r) => r.collection === entry.collection && r.entryId === entry.id && r.where === where,
      );

      if (!same) indexed.references.push(reference);
      else if (live) same.live = true;
    }
  };

  for (const scanned of draft) file(scanned, false);
  for (const scanned of published) file(scanned, true);

  return index;
}
