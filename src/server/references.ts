/**
 * What reaches which library file and which entry, declared by a schema or, for
 * a library file, mentioned in prose, which blocks a deletion but no rename updates.
 */
import { basename } from "pathe";
import { client as config, components } from "virtual:astronaut-cms/server";
import { inParallel } from "@/shared/parallel";
import { libraryAdmits, mediaPath } from "@/shared/media";
import type { Nodes, Root } from "mdast";
import { parseBody, validateTree } from "@/shared/body-validation";
import { descendants } from "@/shared/markdown-images";
import { isAttribute, isJsxElement } from "@/shared/mdx-attributes";
import { dataLeaves } from "@/shared/resolvable-leaves";
import { declaredAssets } from "@/shared/entry-assets";
import { formatPath } from "@/shared/diagnostics";
import { isAbsoluteUrl } from "@/shared/url";
import type { CollectionManifestEntry, EntryContent } from "@/shared/types";
import { found } from "@/server/storage/types";
import { targetKey, type Reference, type ReferenceIndex, type Target } from "@/shared/references";
import type { EntryReader, StoredEntryMeta } from "@/server/storage/types";
import { entryMemo } from "@/server/entry-memo";

/** A reference as one entry holds it, before it is filed under its target. */
interface Mention {
  target: Target;
  where: string;
  declared: boolean;
}

/** A source collection's file, which holds no entries. */
type SourceFile = Pick<StoredEntryMeta, "collection" | "id" | "path">;

/** An entry, or a source file, and everything it references. */
export interface ScannedEntry {
  entry: StoredEntryMeta | SourceFile;
  mentions: Mention[];
}

/** A path-shaped run of prose, bounded since the leading class contains `.` and would backtrack quadratically. */
const PATH_RUN = /(?:https?:)?[\p{L}\p{N}_@.%/+~-]{1,200}\.[\p{L}\p{N}]+/gu;

/** The literal text of a node: its prose or code, a link's URL, or a prop's string. */
function literals(node: Nodes): string[] {
  if (isJsxElement(node)) {
    return node.attributes.flatMap((attr) =>
      isAttribute(attr) && typeof attr.value === "string" ? [attr.value] : [],
    );
  }

  if ("url" in node) return [node.url];

  return "value" in node ? [node.value] : [];
}

/** The tree of a body, null for a data format or a body that does not parse. */
function parsed({ body, format }: EntryContent): Root | null {
  try {
    return parseBody(body, format);
  } catch {
    return null;
  }
}

/** Paths and object-store URLs a body mentions with no schema to declare them: each literal whole and each path-shaped run in it. A body that does not parse is read as prose. */
function* textualPaths(body: string, root: Root | null): Generator<string> {
  for (const text of root ? descendants(root).flatMap(literals) : [body]) {
    for (const candidate of [text.trim(), ...text.matchAll(PATH_RUN).map(([run]) => run)]) {
      // A URL is decoded where it is read as a key, and decoding it twice misreads a literal `%`.
      if (isAbsoluteUrl(candidate)) {
        yield candidate;
        continue;
      }

      try {
        yield decodeURI(candidate);
      } catch {
        yield candidate;
      }
    }
  }
}

/** Everything one entry references, each target once with the strongest evidence for it. */
export function entryMentions(col: CollectionManifestEntry, entry: EntryContent): Mention[] {
  const root = parsed(entry);
  const body = root ? validateTree(root, components) : { leaves: [], images: [] };
  const leaves = [...dataLeaves(col.schema, entry.data), ...body.leaves];
  const mentions: Mention[] = leaves.flatMap((leaf) =>
    leaf.kind === "reference" && leaf.collection
      ? [
          {
            target: { collection: leaf.collection, id: leaf.value },
            where: formatPath(leaf.path),
            declared: true,
          },
        ]
      : [],
  );
  // Keyed by the library file a value resolves to, so a file is counted once however it is spelled.
  const seen = new Set<string>();

  for (const { leaf, location } of declaredAssets(leaves, body.images, config.media, entry.path)) {
    if (!location) continue;

    seen.add(targetKey(location));
    mentions.push({ target: location, where: formatPath(leaf.path), declared: true });
  }

  return [...mentions, ...proseMentions(entry.body, root, entry.path, seen)];
}

/** The library files `text` mentions as prose, past those in `seen`. */
function proseMentions(
  text: string,
  root: Root | null,
  path: string,
  seen = new Set<string>(),
): Mention[] {
  const mentions: Mention[] = [];

  for (const value of textualPaths(text, root)) {
    const location = mediaPath(value, config.media, path);

    if (!location || seen.has(targetKey(location)) || !libraryAdmits(config.media, location)) {
      continue;
    }

    seen.add(targetKey(location));
    mentions.push({ target: location, where: "body", declared: false });
  }

  return mentions;
}

/** An entry that does not parse is read as prose, so the files it mentions still block their deletion. */
const mentionsOf = entryMemo(async (entry, content, reader) => {
  const col = config.collections[entry.collection];

  return content && col
    ? entryMentions(col, content)
    : proseMentions(await reader.readText(entry.path), null, entry.path);
});

/** Every source collection's file, which only the site's parser reads, so as prose. */
async function scanSources(reader: EntryReader): Promise<ScannedEntry[]> {
  const sources = Object.values(config.collections).flatMap(
    ({ name, loaderType, loaderFileName: path }) =>
      loaderType === "source" && path ? [{ collection: name, id: basename(path), path }] : [],
  );

  return inParallel(sources, async (entry) => {
    const text = await found(reader.readText(entry.path));

    return { entry, mentions: proseMentions(text ?? "", null, entry.path) };
  });
}

/**
 * Every entry of every collection, and every source file, with what it references,
 * as `reader` sees them, reading only contents not seen before.
 */
export async function scanEntries(reader: EntryReader): Promise<ScannedEntry[]> {
  const listings = await Promise.all(
    Object.values(config.collections).map((col) => reader.listEntries(col.name)),
  );
  const entries = listings.flat();
  const [mentions, sources] = await Promise.all([mentionsOf(reader, entries), scanSources(reader)]);

  return [
    ...entries.map((entry, index) => ({ entry, mentions: mentions[index] ?? [] })),
    ...sources,
  ];
}

/** Another editor's draft, scanned. */
export interface DraftScan {
  login: string;
  entries: readonly ScannedEntry[];
}

/**
 * The scanned entries filed under the targets they reach. The published scan and the other drafts
 * add only references to targets `isLive` admits, marked by where they were found.
 */
export function referenceIndex(
  draft: readonly ScannedEntry[],
  published: readonly ScannedEntry[],
  isLive: (target: Target) => boolean,
  drafts: readonly DraftScan[] = [],
): ReferenceIndex {
  const index: ReferenceIndex = {};
  const filed = new Map<string, Reference>();
  const file = (
    { entry, mentions }: ScannedEntry,
    origin: Pick<Reference, "own" | "live" | "draft">,
  ): void => {
    for (const { target, where, declared } of mentions) {
      if (!origin.own && !isLive(target)) continue;

      const key = targetKey(target);
      const id = JSON.stringify([key, entry.collection, entry.id, where]);
      const same = filed.get(id);

      if (same) {
        if (origin.live) same.live = true;

        continue;
      }

      const reference: Reference = {
        collection: entry.collection,
        entryId: entry.id,
        where,
        declared,
        ...origin,
      };

      filed.set(id, reference);
      (index[key] ??= { ...target, references: [] }).references.push(reference);
    }
  };

  for (const scanned of draft) file(scanned, { own: true });
  for (const scanned of published) file(scanned, { live: true });

  for (const { login, entries } of drafts) {
    for (const scanned of entries) file(scanned, { draft: login });
  }

  return index;
}
