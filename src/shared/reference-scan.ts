/**
 * A scan reads every entry of several sources, more than one request may, so its caller asks for
 * their texts a batch at a time, parses them and merges what they reference.
 */
import type { CmsCall, OperationInput, OperationName } from "@/server/operations";
import { ContentValidationError, diagnostic } from "@/shared/diagnostics";
import { CmsError } from "@/shared/errors";
import type { EntryReference } from "@/shared/entry-references";
import type { MediaLibraryId } from "@/shared/media";
import { DETAIL_BATCH, TRASH_BATCH } from "@/shared/operations";
import { chunked, inParallel } from "@/shared/parallel";
import {
  blockingReferences,
  describeReference,
  isMedia,
  OWN_DRAFT,
  referenceIndex,
  referencesTo,
  type ReferenceIndex,
  type ScannedEntry,
  type Target,
} from "@/shared/references";
import type { MentionConfig } from "@/shared/mentions";

interface Batch {
  /** How many entries are read of the source. */
  total: number;
  revision: string;
  /** The further sources to scan and their revisions, named by the first batch of the own draft. */
  sources: Record<string, string>;
}

/** Where a batch is read, see the `scanReferences` operation. */
type Place = Omit<OperationInput<"scanReferences">, "targets">;

/** How a scan and what follows it, `Then`, reach the CMS, and what parsing the answers needs, such as a `ToolContext`. */
export interface ScanContext<Then extends OperationName = never> {
  call: CmsCall<"scanReferences" | Then>;
  config: MentionConfig;
}

/** How many of the entries of the scanned sources have been read. */
export interface ScanProgress {
  done: number;
  total: number;
}

/** What a rename rewrites, and the revisions of the scan that found it. */
export interface Referrers {
  referrers: EntryReference[];
  revisions: Record<string, string>;
}

/** The batches read at once, which keeps a provider's rate limit in reach. */
const SCAN_CONCURRENCY = 4;

/** Every batch of the own draft and, unless `ownOnly`, of the further sources, each read at one revision. */
async function everyBatch<B extends Batch>(
  read: (place: Place) => Promise<B>,
  {
    ownOnly,
    onProgress,
  }: { ownOnly?: boolean; onProgress?: (progress: ScanProgress) => void } = {},
) {
  const readAt = async (source: string, place: Place) => {
    const batch = await read(place);

    // Local storage reads its one state, where offsets into a listing that moved could skip an entry.
    if (place.revision !== undefined && batch.revision !== place.revision) {
      throw new CmsError({
        code: "staleReferences",
        message: "The content changed while its references were read. Try again.",
      });
    }

    return { source, place, batch };
  };
  const first = await readAt(OWN_DRAFT, { offset: 0 });
  const { revision: base, sources } = first.batch;
  // A source at the draft's own revision holds nothing else.
  const others = (ownOnly ? [] : Object.entries(sources)).filter(
    ([, revision]) => revision !== base,
  );
  const heads = [
    first,
    ...(await inParallel(
      others,
      ([source, revision]) => readAt(source, { offset: 0, revision, base }),
      SCAN_CONCURRENCY,
    )),
  ];
  const total = heads.reduce((sum, { batch }) => sum + batch.total, 0);
  let done = 0;
  const report = (entries: number) => {
    done += Math.min(entries, DETAIL_BATCH);
    onProgress?.({ done, total });
  };

  for (const { batch } of heads) report(batch.total);

  const further = heads.flatMap(({ source, place, batch: { total, revision } }) =>
    Array.from({ length: Math.ceil(total / DETAIL_BATCH) - 1 }, (_, index) => {
      const offset = (index + 1) * DETAIL_BATCH;

      return { source, left: total - offset, place: { ...place, revision, offset } };
    }),
  );
  const rest = await inParallel(
    further,
    async ({ source, left, place }) => {
      const batch = await readAt(source, place);

      report(left);

      return batch;
    },
    SCAN_CONCURRENCY,
  );

  return {
    batches: [...heads, ...rest],
    revisions: { [OWN_DRAFT]: base, ...sources },
  };
}

/** One batch of a source, its texts parsed into what they reference. */
const readBatch =
  ({ call, config }: ScanContext, targets?: Target[]) =>
  async (place: Place) => {
    const { files, ...batch } = await call("scanReferences", { ...place, targets });
    const { scanEntries } = await import("@/shared/mentions");
    const entries: ScannedEntry[] = await scanEntries(config, files, targets);

    return { ...batch, entries };
  };

/** What references `targets`, or everything without them, and the revision each source was read at. */
export async function readReferences(
  context: ScanContext,
  targets?: Target[],
  options: { ownOnly?: boolean; onProgress?: (progress: ScanProgress) => void } = {},
): Promise<{ index: ReferenceIndex; revisions: Record<string, string> }> {
  const { batches, revisions } = await everyBatch(readBatch(context, targets), options);
  const sources = Map.groupBy(batches, ({ source }) => source);
  const index = referenceIndex(
    new Map(
      [...sources].map(([source, group]) => [source, group.flatMap(({ batch }) => batch.entries)]),
    ),
  );

  return { index, revisions };
}

/** The draft's entries declaring a reference to `target`, which a rename of it rewrites. */
export function referrersIn(
  { index, revisions }: { index: ReferenceIndex; revisions: Record<string, string> },
  target: Target,
): Referrers {
  const referrers = referencesTo(index, target).flatMap(({ own, declared, collection, entryId }) =>
    own && declared ? [{ collection, id: entryId }] : [],
  );

  return { referrers, revisions };
}

/** As {@link referrersIn}, by a scan of the draft, which is all a rename rewrites. */
export async function referrersOf(context: ScanContext, target: Target): Promise<Referrers> {
  return referrersIn(await readReferences(context, [target], { ownOnly: true }), target);
}

type RenameInput<K extends "renameEntry" | "renameMedia" | "replaceMedia"> = Omit<
  OperationInput<K>,
  keyof Referrers
>;

/** Renames an entry, rewriting the references a scan finds to it. */
export async function renameEntry(
  context: ScanContext<"renameEntry">,
  input: RenameInput<"renameEntry">,
) {
  const { collection, id } = input;

  return context.call("renameEntry", {
    ...input,
    ...(await referrersOf(context, { collection, id })),
  });
}

/** Renames a media file, rewriting the references a scan finds to it. */
export async function renameMedia(
  context: ScanContext<"renameMedia">,
  input: RenameInput<"renameMedia">,
) {
  const { library, from: path } = input;

  return context.call("renameMedia", {
    ...input,
    ...(await referrersOf(context, { library, path })),
  });
}

/** Points the references a scan finds to a file at its replacement. */
export async function replaceMedia(
  context: ScanContext<"replaceMedia">,
  input: RenameInput<"replaceMedia">,
) {
  const { library, from: path } = input;

  return context.call("replaceMedia", {
    ...input,
    ...(await referrersOf(context, { library, path })),
  });
}

/**
 * Refuses to delete `target` while references block it, see {@link blockingReferences},
 * answering with the revisions the deletion requires to still hold.
 */
export async function assertUnreferenced(
  context: ScanContext,
  target: Target,
): Promise<Record<string, string>> {
  const { index, revisions } = await readReferences(context, [target]);
  const blocking = blockingReferences(target, referencesTo(index, target));

  if (blocking.length === 0) return revisions;

  const name = isMedia(target) ? `"${target.path}"` : `${target.collection}/${target.id}`;

  throw new ContentValidationError([
    diagnostic(
      `${name} is still referenced by ${blocking.map(describeReference).join(", ")}. Update them first.`,
    ),
  ]);
}

/** Trashes those of `paths` no content of any source mentions, answering with how many. */
export async function trashUnused(
  { call, config }: ScanContext<"trashUnusedMedia">,
  library: MediaLibraryId,
  paths: readonly string[],
): Promise<number> {
  const { batches, revisions } = await everyBatch(async (place) => {
    const { files, ...batch } = await call("scanReferences", place);
    const { mentionedPaths } = await import("@/shared/mentions");

    return { ...batch, used: await mentionedPaths(config, files, library, paths) };
  });
  const used = new Set(batches.flatMap(({ batch }) => batch.used));
  const unused = paths.filter((path) => !used.has(path));
  let trashed = 0;

  // The server refuses the revisions of a scan content has moved past.
  for (const group of chunked(unused, TRASH_BATCH)) {
    const answer = await call("trashUnusedMedia", { library, paths: group, revisions });

    trashed += answer.trashed.length;
  }

  return trashed;
}
