/** What the reference scan produces and how the admin reads it: a JSON record keyed by {@link targetKey}, built by `server/references.ts`. */
import type { EntryReference } from "@/shared/entry-references";
import type { MediaLibraryId, MediaLocation } from "@/shared/media";

/** What a reference points at, a library file or an entry. */
export type Target = MediaLocation | EntryReference;

/** A reference an entry holds. */
export interface Reference {
  collection: string;
  entryId: string;
  /** The field or prop holding it, or the body it was found in. */
  where: string;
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
export type ReferenceAction = "delete" | "rename";

export const isMedia = (target: Target): target is MediaLocation => "library" in target;

/** A target as one key, which no file and entry share. */
export const targetKey = (target: Target): string =>
  JSON.stringify(
    isMedia(target)
      ? ["media", target.library, target.path]
      : ["entry", target.collection, target.id],
  );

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
export function staleReferences(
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

/** How a reference reads wherever one is shown. */
export function describeReference(reference: Reference): string {
  const where = `${reference.collection} / ${reference.entryId} (${reference.where})`;

  return reference.draft ? `${where} in the draft of ${reference.draft}` : where;
}
