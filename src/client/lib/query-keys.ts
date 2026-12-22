/**
 * Every CMS query key, and what each operation ages. Stated per operation, so
 * every caller of `call` inherits it, whoever made the write.
 */
import type { QueryKey } from "@tanstack/react-query";
import type { OperationInput, OperationName } from "@/server/operations";
import { queryClient } from "@/client/lib/query-client";
import { isTransactionalMedia, type MediaLibraryId } from "@/shared/media";
import { targetKey, type ReferenceAction, type Target } from "@/shared/references";
import type { DeploymentTarget, MediaFile } from "@/shared/types";

const root = ["cms"] as const;

export const cmsKeys = {
  /** Everything the CMS caches, for the writes that age all of it. */
  all: root,
  entries: (collection: string) => [...root, "entries", collection],
  /**
   * The fields of one batch of a listing by the contents they are read from, without a batch those of
   * every one. Under `entries`, so a write reads anew what names no contents.
   */
  entryFields: (collection: string, batch?: readonly { id: string; blob?: string }[]) => [
    ...root,
    "entries",
    collection,
    "fields",
    ...(batch ? [batch.map(({ id, blob }) => [id, blob])] : []),
  ],
  /** Without an id: every entry of the collection. */
  entry: (collection: string, id?: string) =>
    id === undefined ? [...root, "entry", collection] : [...root, "entry", collection, id],
  fileLayout: (collection: string) => [...root, "file-layout", collection],
  source: (collection: string) => [...root, "source", collection],
  deployment: (target: DeploymentTarget, revision?: string) =>
    revision ? [...root, "deployment", target, revision] : [...root, "deployment", target],
  changes: [...root, "changes"],
  /** Without a digest: those of every changeset. */
  comparisons: (digest?: string) =>
    digest === undefined ? [...root, "comparison"] : [...root, "comparison", digest],
  media: (library: MediaLibraryId) => [...root, "media", library],
  trash: (library: MediaLibraryId) => [...root, "trash", library],
  /** Apart from `media`, as a size holds for the version it was read at. */
  mediaSizes: (library: MediaLibraryId, files: readonly Pick<MediaFile, "path" | "version">[]) => [
    ...root,
    "media-sizes",
    library,
    files.map(({ path, version }) => [path, version]),
  ],
  references: [...root, "references"],
  /** A dialog's check, apart from `references`, so what it writes does not scan again while it closes. */
  referenceCheck: (action: ReferenceAction, target: Target | null) => [
    ...root,
    "reference-check",
    action,
    target && targetKey(target),
  ],
  /** What discarding one change restores, apart from `comparison`, whose results count as reviewed. */
  restoredReferences: (digest: string, path: string) => [
    ...root,
    "restored-references",
    digest,
    path,
  ],
} as const;

/**
 * A library write changes its listing and, only where the
 * library is part of the repository, the changeset it joins. A live object
 * store is not a backend the CMS commits to, so nothing pending moves there.
 *
 * Read when the write happens rather than at module scope: the config is
 * delivered at runtime, and a library write is rare enough that the array costs
 * nothing (a collection write, which is not, names a constant).
 */
const mediaWrite = ({ library }: { library: MediaLibraryId }): QueryKey[] => [
  cmsKeys.media(library),
  isTransactionalMedia(library) ? cmsKeys.changes : cmsKeys.trash(library),
];

/**
 * Everything a write to a collection ages: the listing, the entries (in a file
 * collection they share one container, so a write to any of them moves the
 * version the rest are holding), the container's own record, what content
 * references, and the changeset.
 *
 * A version is only worth carrying if it is never left behind, so the set is
 * deliberately one set. Choosing per operation is how the container version
 * survived a reorder, and the next reorder was then refused as stale.
 */
const collectionWrite = ({ collection }: { collection: string }): QueryKey[] => [
  cmsKeys.entries(collection),
  cmsKeys.entry(collection),
  cmsKeys.fileLayout(collection),
  // What content references is derived from entries, so it ages with them.
  cmsKeys.references,
  cmsKeys.changes,
];

/**
 * A rename rewrites the entries referencing what it renamed, in whichever
 * collection they are, so it ages every entry rather than one collection's.
 */
const RENAME: QueryKey[] = [
  [...root, "entries"],
  [...root, "entry"],
  [...root, "file-layout"],
  cmsKeys.references,
  cmsKeys.changes,
];

/**
 * Total over the write operations, which is what the tests pin: an operation
 * missing from here is a write that leaves the admin showing what it replaced,
 * and an empty list is that decision made deliberately.
 */
export const INVALIDATIONS: { [K in OperationName]?: (input: OperationInput<K>) => QueryKey[] } = {
  saveEntry: collectionWrite,
  deleteEntry: collectionWrite,
  renameEntry: () => RENAME,
  duplicateEntry: collectionWrite,
  reorderEntries: collectionWrite,
  // A source collection has no entries the CMS reads, so its file is all a save ages.
  saveSource: ({ collection }) => [cmsKeys.source(collection), cmsKeys.changes],
  // Reads move to the published branch, whose versions differ on GitLab.
  publish: () => [cmsKeys.all],
  // The new revision changes the preview query key.
  buildBranch: () => [cmsKeys.changes],
  // Both actions can replace any previously cached entry or media file.
  update: () => [cmsKeys.all],
  discard: () => [cmsKeys.all],
  renameMedia: (input) => [...mediaWrite(input), ...RENAME],
  replaceMedia: (input) => [...mediaWrite(input), ...RENAME],
  deleteMedia: mediaWrite,
  trashUnusedMedia: mediaWrite,
  restoreMedia: mediaWrite,
  purgeTrash: mediaWrite,
  // The bytes land afterwards, so whoever calls `uploadMedia` ages the library.
  beginUpload: () => [],
};

/** What a completed operation aged. A read ages nothing. */
export function keysFor<K extends OperationName>(op: K, input: OperationInput<K>): QueryKey[] {
  return INVALIDATIONS[op]?.(input) ?? [];
}

/**
 * Ages the given keys, each one once. A batch of writes to the same collection
 * names the same handful of keys over and over, and every `invalidateQueries`
 * is a full walk of the query cache.
 */
export function invalidate(keys: readonly QueryKey[]): void {
  for (const queryKey of new Map(keys.map((key) => [JSON.stringify(key), key])).values()) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** What an upload ages, once the bytes have actually landed. */
export const invalidateMedia = (library: MediaLibraryId): void =>
  invalidate(mediaWrite({ library }));
