/** What the reference scan produces and how it is read: a JSON record keyed by {@link targetKey}, merged from the batches of `shared/reference-scan.ts`. */
import { formatPath, type DiagnosticPath } from "@/shared/diagnostics";
import type { EntryReference } from "@/shared/entry-references";
import { isTransactionalMedia, type MediaLibraryId, type MediaLocation } from "@/shared/media";
import type { EntryFormat } from "@/shared/types";

/** What a reference points at, a library file or an entry. */
export type Target = MediaLocation | EntryReference;

/** A reference an entry holds. */
export interface Reference {
  collection: string;
  entryId: string;
  /** The field or prop holding it, or the body it was found in. */
  where: DiagnosticPath;
  /** False when only a textual match backs it, which a rename cannot update. */
  declared: boolean;
  /** Held by the asking editor's draft, which a rename rewrites. */
  own?: true;
  /** Held by the published content, which a change outside the changeset breaks at once. */
  live?: true;
  /** Held by this editor's draft, another than the one asking, which a change outside the changeset breaks as well. */
  draft?: string;
}

/** One target and everything that reaches it. */
type IndexedTarget = Target & { references: Reference[] };

/** Everything content reaches, in both libraries and every collection, by {@link targetKey}. */
export type ReferenceIndex = Record<string, IndexedTarget>;

/** What a reference check is for. */
export type ReferenceAction = "delete" | "rename" | "discard";

export const isMedia = (target: Target): target is MediaLocation => "library" in target;

/** A target as one key, which no file and entry share. */
export const targetKey = (target: Target): string =>
  JSON.stringify(
    isMedia(target)
      ? ["media", target.library, target.path]
      : ["entry", target.collection, target.id],
  );

/** Whether a change to `target` reaches the live site at once, outside the changeset. */
export const isLive = (target: Target): boolean =>
  isMedia(target) && !isTransactionalMedia(target.library);

/** The asking editor's draft as a source of a scan, the others being the published content and other drafts. */
export const OWN_DRAFT = "";
export const PUBLISHED = "published";
export const draftSource = (login: string): string => `draft:${login}`;

/** A reference as one entry holds it, before it is filed under its target. */
export interface Mention {
  target: Target;
  where: DiagnosticPath;
  declared: boolean;
}

/** One content file of a scan batch, as the server sends it. */
export interface ScannedText {
  path: string;
  /** Names the contents, where the listing does. */
  blob?: string;
  text: string;
  /** The entries the file holds, a source file standing for itself, without a format. */
  entries: (EntryReference & { format?: EntryFormat })[];
}

/** An entry, or a source file, which has no format, and what it references. */
export interface ScannedEntry {
  entry: EntryReference & { path: string; format?: EntryFormat };
  mentions: Mention[];
}

/**
 * The scanned entries of each source filed under the targets they reach, the own draft given before the
 * published content, so a reference both hold is filed once. The published content and the other drafts
 * add only references to targets {@link isLive} admits, marked by where they were found.
 */
export function referenceIndex(
  sources: ReadonlyMap<string, readonly ScannedEntry[]>,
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

  for (const [source, entries] of sources) {
    const origin =
      source === OWN_DRAFT
        ? { own: true as const }
        : source === PUBLISHED
          ? { live: true as const }
          : { draft: source.slice(draftSource("").length) };

    for (const scanned of entries) file(scanned, origin);
  }

  return index;
}

/** What reaches one target, from an index the caller already has. */
export const referencesTo = (index: ReferenceIndex, target: Target): Reference[] =>
  index[targetKey(target)]?.references ?? [];

/**
 * The references that refuse deleting their target, any but an entry's own. None refuses a rename,
 * since the repository library moves a file in the commit that rewrites its references,
 * and an object store keeps the original for whatever still uses it.
 */
export function blockingReferences(target: Target, references: Reference[]): Reference[] {
  return references.filter(
    (reference) =>
      isMedia(target) ||
      reference.collection !== target.collection ||
      reference.entryId !== target.id,
  );
}

/** Site usage affects the media list without creating a reference that blocks deletion. */
export function mediaUsage(
  index: ReferenceIndex | undefined,
  library: MediaLibraryId,
  paths: string[],
  isSiteMedia?: (file: MediaLocation) => boolean,
) {
  const used = new Map<string, { count: number; site: boolean }>();

  for (const path of paths) {
    const file = { library, path };
    const count = index ? referencesTo(index, file).length : 0;
    const site = isSiteMedia?.(file) ?? false;

    if (count || site) used.set(path, { count, site });
  }

  return used;
}

/** A reference to a file the library does not hold. */
interface StaleReference extends Reference {
  path: string;
}

/**
 * References into one library pointing at nothing, only schema-declared ones, since a textual match
 * can stop a deletion but not accuse an entry, as prose can hold a path-shaped string.
 */
export function danglingReferences(
  index: ReferenceIndex,
  library: MediaLibraryId,
  paths: string[],
): StaleReference[] {
  const existing = new Set(paths);

  return Object.values(index).flatMap((target) =>
    isMedia(target) && target.library === library && !existing.has(target.path)
      ? target.references.flatMap((r) => (r.declared ? [{ ...r, path: target.path }] : []))
      : [],
  );
}

/** How a reference reads to agents, the admin words it for editors in `client/lib/reference-label.ts`. */
export function describeReference(reference: Reference): string {
  const where = `${reference.collection} / ${reference.entryId} (${formatPath(reference.where)})`;

  return reference.draft ? `${where} in the draft of ${reference.draft}` : where;
}
