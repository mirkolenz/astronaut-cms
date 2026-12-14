/**
 * What the reference scan produces and how the admin reads it. The index is built on the server
 * (see `server/references.ts`) and travels as JSON, so it is a record keyed by {@link targetKey}.
 */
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
  /** Held by the published content, which a change outside the changeset breaks at once. */
  live?: true;
}

/** One target and everything that reaches it. */
export type IndexedTarget = Target & { references: Reference[] };

/** Everything content reaches, in both libraries and every collection, by {@link targetKey}. */
export type ReferenceIndex = Record<string, IndexedTarget>;

/** What a reference may refuse. */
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
 * The references that refuse an action on their target. A deletion is refused
 * by every one but an entry's own to itself, a rename only by those the live
 * site holds, since the changeset updates the rest.
 */
export function blockingReferences(
  target: Target,
  references: Reference[],
  action: ReferenceAction,
): Reference[] {
  if (action === "rename") return references.filter((reference) => reference.live);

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
 * References into one library pointing at nothing. Only schema-declared ones are
 * reported: a textual match is good enough to stop a deletion but not to accuse
 * an entry of being broken, since prose can hold a path-shaped string that names
 * no asset.
 *
 * With the repository library the build catches these, with an object store
 * nothing else does, which is why the admin reports them.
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
  return `${reference.collection} / ${reference.entryId} (${reference.where})`;
}
