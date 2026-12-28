/**
 * Everything the CMS can do. No operation accepts an arbitrary repository path, branch or
 * provider parameter, and only reads of the configured content name a commit, which the editor's
 * own token has to reach. The typed client and the assistant's tools are projections of this registry.
 */
import { z } from "astro/zod";
import { client, loadSiteMediaHook, thumbnails } from "virtual:astronaut-cms/server";
import { componentEntries } from "@/shared/component-lookup";
import { referencedCollections, referenceSchema } from "@/shared/entry-references";
import { collectionEnum } from "@/shared/collection-schema";
import {
  ALL_FORMATS,
  DEFAULT_SORT,
  DEPLOYMENT_TARGETS,
  entryTitle,
  orderEntries,
  sortKey,
  type MediaFile,
} from "@/shared/types";
import {
  ContentValidationError,
  diagnostic,
  zodDiagnostics,
  type Diagnostic,
} from "@/shared/diagnostics";
import {
  draftSource,
  isLive,
  isMedia,
  OWN_DRAFT,
  PUBLISHED,
  targetKey,
  type Target,
} from "@/shared/references";
import { listAll, scanTexts, sourceFiles } from "@/server/references";
import { renamed, rewriteEntry } from "@/server/rewrite";
import { fieldBatches } from "@/shared/entry-listing";
import { inParallel } from "@/shared/parallel";
import { DETAIL_BATCH, FIELD_BATCH, TRASH_BATCH, UNUSED_GRACE_MS } from "@/shared/operations";
import { reviewChange } from "@/server/change-review";
import { validateReorder } from "@/server/validation";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/errors";
import { GIT_SHA } from "@/shared/repo";
import { BoundedCache, contentKey } from "@/shared/coalesce";
import {
  type EntryEdit,
  type EntryReader,
  type MediaBackend,
  type StoredEntryMeta,
} from "@/server/storage/types";
import type { Failure } from "@/shared/errors";
import {
  hashedMediaPath,
  isTransactionalMedia,
  mediaLibraries,
  type MediaLocation,
} from "@/shared/media";
import { sha256Schema } from "@/server/lfs";
import { ObjectStoreLibrary } from "@/server/media";
import { sha256Stream } from "@/server/digest";
import { mediaStream } from "@/server/library-path";

/**
 * One operation: a schema for what the caller may send and a handler that runs with the request's context.
 * The input type is a phantom, so the browser can type a call without importing the module.
 */
export interface Operation<I, O> {
  readonly input?: I;
  readonly schema: z.ZodType;
  run(ctx: RequestContext, raw: unknown): Promise<O>;
}

function op<S extends z.ZodType, O>(
  schema: S,
  handler: (ctx: RequestContext, input: z.output<S>) => Promise<O>,
): Operation<z.input<S>, O> {
  return {
    schema,
    run: (ctx, raw) => {
      const parsed = schema.safeParse(raw);

      // Findings rather than a Zod dump, which the assistant reads back to correct itself.
      if (!parsed.success) {
        throw new ContentValidationError(zodDiagnostics(parsed.error.issues));
      }

      return handler(ctx, parsed.data);
    },
  };
}

const ok = { ok: true } as const;

const none = z.object({});

const collection = collectionEnum(client.collections);

const entryRef = z.object({ collection, id: z.string() });

/** The version the caller read, echoed back so a write cannot silently discard one that landed in between. */
const expectedVersion = z.string().optional();

const rename = entryRef.extend({ newId: z.string() });

/** The revision a scan read each source at, which what it allows requires to still hold. */
const revisions = z.record(z.string(), z.string());

/** What a rename rewrites, as the caller's scan found it at `revisions`, see `shared/reference-scan`. */
const scanned = z.object({ referrers: z.array(entryRef), revisions });

const saveRequest = z.object({
  data: z.record(z.string(), z.unknown()),
  body: z.string(),
  format: z.enum(ALL_FORMATS),
  createOnly: z.boolean().optional(),
  expectedVersion,
});

const mediaPathSchema = z.string().min(1);

/** Which library a media operation addresses, refused where the site has no object store. */
const library = z.enum(mediaLibraries(client.media));

const mediaFile = z.object({ library, path: mediaPathSchema });

/** The own draft, the published content or another editor's draft, by a branch name without dot segments. */
const scanSource = z.string().regex(/^(published|draft:[\w-][\w.-]*(\/[\w-][\w.-]*)*)?$/);

/**
 * The commit the first batch of a listing was read at, which the others name, so they agree with it
 * and none looks its branch up again. Local storage has a single state and reads that.
 */
const listedRevision = z.string().regex(GIT_SHA).optional();

/** One batch of one source of a scan. */
const scanBatch = z.object({
  source: scanSource,
  offset: z.number().int().nonnegative(),
  revision: listedRevision,
});

/** Whether any library writes outside the changeset, which is what the published scan is for. */
const hasLiveLibrary = mediaLibraries(client.media).some((id) => !isTransactionalMedia(id));

/** The collections a field or component prop can declare a reference to, all a scan can find. */
const referable = new Set(
  [
    ...Object.values(client.collections).map((col) => col.schema),
    ...componentEntries(client.components).map(([, def]) => def.props),
  ].flatMap((schema) => {
    const references = schema && referenceSchema(schema);

    return references ? referencedCollections(references) : [];
  }),
);

const changedSinceScan = (): HttpError =>
  new HttpError(
    "The content changed since its references were read. Nothing was written, try again.",
    "staleReferences",
  );

/** The published content and every other editor's draft, which a change outside the changeset may break as well. */
const liveSources = async (ctx: RequestContext): Promise<string[]> => [
  PUBLISHED,
  ...(await ctx.storage.otherDrafts()).map(draftSource),
];

/** One source as it was at `revision`, or as it is where none is given. Local storage always reads its working tree. */
function scanReader(ctx: RequestContext, source: string, revision?: string): EntryReader {
  if (source === OWN_DRAFT) {
    return revision === undefined ? ctx.storage : ctx.draft(ctx.session.login, revision);
  }

  if (source === PUBLISHED) return ctx.published(revision);

  return ctx.draft(source.slice(draftSource("").length), revision);
}

/** Refuses where a source moved since a scan read it, `live` covering the {@link liveSources} too. */
async function assertUnmoved(
  ctx: RequestContext,
  seen: z.output<typeof revisions>,
  live: boolean,
): Promise<void> {
  const sources = [OWN_DRAFT, ...(live ? await liveSources(ctx) : [])];

  await inParallel(sources, async (source) => {
    if ((await scanReader(ctx, source).revision()) !== seen[source]) throw changedSinceScan();
  });
}

/** The entries of one batch of a source, the source files coming with the first, `live` scanning the {@link liveSources} too. */
async function sourceBatch(
  ctx: RequestContext,
  { source, offset, revision: pinned }: z.output<typeof scanBatch>,
  live: boolean,
) {
  const reader = scanReader(ctx, source, pinned);
  const [listed, revision, sources] = await Promise.all([
    listAll(reader),
    reader.revision(),
    live && source === OWN_DRAFT && offset === 0 ? liveSources(ctx) : [],
  ]);

  const entries = listed.slice(offset, offset + DETAIL_BATCH);

  return {
    reader,
    entries: offset === 0 ? [...entries, ...sourceFiles()] : entries,
    batch: { total: listed.length, revision, sources },
  };
}

/** The referrers rewritten to name `to`, refused where the draft moved since they were found. A textual mention is left as it is. */
async function renameEdits(
  ctx: RequestContext,
  from: Target,
  to: string,
  { referrers, revisions }: z.output<typeof scanned>,
): Promise<EntryEdit[]> {
  await assertUnmoved(ctx, revisions, false);

  const wanted = new Set(referrers.map(targetKey));
  const listings = await inParallel(
    [...new Set(referrers.map(({ collection }) => collection))],
    (collection) => ctx.storage.listEntries(collection),
  );
  const metas = listings.flat().filter((entry) => wanted.has(targetKey(entry)));
  // Read in bulk where that names versions, which the commit requires to still hold.
  const entries = await ctx.storage.readEntries(metas, true);

  return metas.flatMap(({ collection }, index) => {
    const col = client.collections[collection];
    const entry = entries[index];
    const edit = col && entry && rewriteEntry(col, entry, renamed(from, to, entry.path));

    return edit ? [edit] : [];
  });
}

function assertValid(diagnostics: Diagnostic[]): void {
  if (diagnostics.length > 0) throw new ContentValidationError(diagnostics);
}

/** The single-finding form, which is what every guard below reports. */
function refuse(message: string): never {
  throw new ContentValidationError([diagnostic(message)]);
}

/** Only an object store keeps a trash, a repository keeping deleted files in git. */
function trashOf(media: MediaBackend): ObjectStoreLibrary {
  if (!(media instanceof ObjectStoreLibrary)) {
    refuse(
      "This library keeps no trash. Discard the pending changes to bring a deleted file back.",
    );
  }

  return media;
}

/** The path names a file the library holds, since "no such key" from a store reads as a failure rather than a mistake. */
async function assertInLibrary(
  ctx: RequestContext,
  { library, path }: MediaLocation,
): Promise<void> {
  if ((await ctx.media(library).existingMedia([path])).has(path)) return;

  refuse(`"${path}" is not in the ${library} media library. Use a path listMedia reports.`);
}

/** The SHA-256 of a library file's bytes, from the store itself, since a CDN in front may serve stale ones. */
async function storedSha256(media: MediaBackend, path: string): Promise<string> {
  const content =
    media instanceof ObjectStoreLibrary
      ? { body: await media.download(path) }
      : await media.readMedia(path);

  return (await sha256Stream(await mediaStream(content))).oid;
}

export async function assertSiteMediaEditable(file: MediaLocation): Promise<void> {
  const isSiteMedia = await loadSiteMediaHook();

  if (isSiteMedia?.(file)) refuse(`"${file.path}" is used directly by the site.`);
}

/** What a listing reads off entries, by the contents it was read from, so only unseen contents are read. */
const knownFields = new BoundedCache<{ title: string | undefined; value: unknown }>(20_000);

/**
 * What a listing reads off each entry's data, which is its frontmatter alone, no body being parsed.
 * One that does not parse keeps its listed title and sorts last, rather than hiding the collection.
 */
async function listedFields(storage: EntryReader, entries: readonly StoredEntryMeta[]) {
  const keys = entries.map(contentKey);
  const fields = keys.map((key) => (key ? knownFields.get(key) : undefined));
  const unread = entries.flatMap((entry, index) => (fields[index] ? [] : [{ entry, index }]));
  const contents = await storage.readEntries(unread.map(({ entry }) => entry));

  for (const [position, { entry, index }] of unread.entries()) {
    const col = client.collections[entry.collection];
    const content = contents[position];
    const read = content
      ? {
          title: entryTitle(content.data, col),
          value: col?.sort.by === "field" ? content.data[col.sort.field] : undefined,
        }
      : { title: entry.title, value: undefined };
    fields[index] = knownFields.keep(keys[index], read);
  }

  return fields;
}

/** A listing, and the revision to read its entries' fields at, where it takes that and the storage has several. */
export interface EntryListing {
  revision?: string;
  entries: StoredEntryMeta[];
}

/** A collection's entries in its order, but for what only reading each file tells, see `titledEntries`. */
async function listInOrder(ctx: RequestContext, collection: string): Promise<EntryListing> {
  const entries = await ctx.storage.listEntries(collection);
  const col = client.collections[collection];
  const sort = col?.sort ?? DEFAULT_SORT;
  // A file collection's one container is read for its listing already, so its field order comes free.
  const fields =
    col?.loaderType === "file" && sort.by === "field"
      ? await listedFields(ctx.storage, entries)
      : [];
  const values = new Map(entries.map(({ id }, index) => [id, fields[index]?.value]));

  // Each entry's blob tells the caller which changed since it last read its fields.
  const ordered = orderEntries(
    entries,
    sort,
    (entry) => values.get(entry.id),
    entries.map((entry) => entry.id),
  );

  // The listing looked the branch up already, so naming its commit costs no request.
  const revision = fieldBatches(col, ordered).length > 0 ? await ctx.storage.pinned() : undefined;

  return { revision, entries: ordered };
}

export const operations = {
  listEntries: op(z.object({ collection }), (ctx, input) => listInOrder(ctx, input.collection)),

  /** The titles and sort keys of a batch of entries. */
  getEntryFields: op(
    z.object({
      collection,
      ids: z.array(z.string()).max(FIELD_BATCH),
      revision: listedRevision,
    }),
    async (ctx, { collection, ids, revision }) => {
      const reader = scanReader(ctx, OWN_DRAFT, revision);
      const wanted = new Set(ids);
      const entries = (await reader.listEntries(collection)).filter(({ id }) => wanted.has(id));
      const fields = await listedFields(reader, entries);

      return entries.map(({ id, blob }, index) => ({
        id,
        blob,
        title: fields[index]?.title,
        key: sortKey(fields[index]?.value),
      }));
    },
  ),

  getEntry: op(entryRef, (ctx, { collection, id }) => ctx.storage.getEntry(collection, id)),

  /** Answers with the new version, so the editor can save again without re-reading. */
  saveEntry: op(entryRef.extend({ entry: saveRequest }), async (ctx, { collection, id, entry }) => {
    const version = await ctx.storage.saveEntry(collection, id, entry);

    return { ...ok, ...(version && { version }) };
  }),

  /** The caller checks that nothing references the entry, see `shared/reference-scan`. */
  deleteEntry: op(entryRef.extend({ expectedVersion, revisions }), async (ctx, input) => {
    await assertUnmoved(ctx, input.revisions, false);
    await ctx.storage.deleteEntry(input.collection, input.id, input.expectedVersion);

    return ok;
  }),

  /** Updates every reference to the entry in the same commit. */
  renameEntry: op(
    rename.extend({ expectedVersion, ...scanned.shape }),
    async (ctx, { collection, id, newId, expectedVersion, ...scan }) => {
      const edits = await renameEdits(ctx, { collection, id }, newId, scan);

      await ctx.storage.renameEntry(collection, id, newId, expectedVersion, edits);

      return ok;
    },
  ),

  /** No `expectedVersion`, the copy landing at an id nothing has read. The backend checks for an occupied destination. */
  duplicateEntry: op(rename, async (ctx, { collection, id, newId }) => {
    await ctx.storage.duplicateEntry(collection, id, newId);

    return ok;
  }),

  reorderEntries: op(
    z.object({ collection, ids: z.array(z.string()), expectedVersion }),
    async (ctx, input) => {
      const existing = (await ctx.storage.listEntries(input.collection)).map((entry) => entry.id);

      assertValid(validateReorder(existing, input.ids));

      await ctx.storage.reorderEntries(input.collection, input.ids, input.expectedVersion);

      return ok;
    },
  ),

  getFileLayout: op(z.object({ collection }), (ctx, input) =>
    ctx.storage.getFileLayout(input.collection),
  ),

  // --- Source collections --------------------------------------------------

  /** The file of a source collection as text, refused for any other collection. */
  getSource: op(z.object({ collection }), (ctx, input) => ctx.storage.getSource(input.collection)),

  /** Answers with the file's new version, as `saveEntry` does. */
  saveSource: op(
    z.object({ collection, content: z.string(), expectedVersion }),
    async (ctx, { collection, content, expectedVersion }) => {
      const version = await ctx.storage.saveSource(collection, content, expectedVersion);

      return { ...ok, ...(version && { version }) };
    },
  ),

  // --- The changeset -------------------------------------------------------

  getDeployment: op(z.object({ target: z.enum(DEPLOYMENT_TARGETS) }), (ctx, input) =>
    ctx.storage.getDeployment(input.target),
  ),

  buildBranch: op(z.object({ retry: z.boolean().optional() }), async (ctx, input) => {
    await ctx.storage.buildBranch(input.retry);

    return ok;
  }),
  getChanges: op(none, (ctx) => ctx.storage.getChanges()),

  getChangeDetail: op(z.object({ path: z.string(), digest: z.string() }), async (ctx, input) =>
    reviewChange(
      client.collections,
      input.path,
      await ctx.storage.getChangeDetail(input.path, input.digest),
    ),
  ),

  // The digest names the reviewed changeset, so anything written since blocks the publish.
  publish: op(z.object({ digest: z.string() }), async (ctx, input) => {
    await ctx.storage.publish(input.digest);

    return ok;
  }),

  update: op(none, async (ctx) => {
    await ctx.storage.update();

    return ok;
  }),

  discard: op(z.object({ digest: z.string(), path: z.string().optional() }), async (ctx, input) => {
    await ctx.storage.discard(input.digest, input.path);

    return ok;
  }),

  // --- Media ---------------------------------------------------------------

  listMedia: op(z.object({ library }), async (ctx, input) =>
    (await ctx.media(input.library).listMedia())
      .map((file): MediaFile => {
        const thumbnail = file.version && thumbnails.get(file.version);

        return thumbnail ? { ...file, thumbnail } : file;
      })
      .toSorted((a, b) => a.path.localeCompare(b.path)),
  ),

  /** The sizes a listing left out, by path, none from a library that lists them all. */
  getMediaSizes: op(
    z.object({ library, paths: z.array(mediaPathSchema).min(1).max(DETAIL_BATCH) }),
    async (ctx, { library, paths }) => (await ctx.media(library).mediaSizes?.(paths)) ?? {},
  ),

  /**
   * Begins an object-store upload, answering with the path the file lands on, which carries the content hash,
   * so a key never comes to hold other bytes and can be served as immutable.
   */
  beginUpload: op(
    mediaFile.extend({ size: z.number().int().nonnegative(), sha256: sha256Schema }),
    async (ctx, { library, path, size, sha256 }) => {
      const media = ctx.media(library);

      if (!media.beginUpload) {
        refuse("A repository file is uploaded through the server.");
      }

      const named = hashedMediaPath(path, sha256);

      return { ...(await media.beginUpload(named, { size, sha256 })), path: named };
    },
  ),

  /**
   * Every reference in the draft updated. The repository library moves the file in that commit,
   * an object store copies it under its content hash and keeps the original for whatever still uses it.
   * Answers with the path the file has now.
   */
  renameMedia: op(
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema, ...scanned.shape }),
    async (ctx, { library, from, to, ...scan }) => {
      const file = { library, path: from };

      await assertSiteMediaEditable(file);
      await assertInLibrary(ctx, file);

      if (isTransactionalMedia(library)) {
        const edits = await renameEdits(ctx, file, to, scan);

        await ctx.storage.updateReferences(edits, `rename ${from} to ${to}`, { from, to });

        return { ...ok, path: to };
      }

      const media = ctx.media(library);
      // Hashed anew, since a name can look like it carries a hash it does not.
      const target = hashedMediaPath(to, await storedSha256(media, from));
      // Before the copy, so a refused rename leaves none behind.
      const edits = await renameEdits(ctx, file, target, scan);

      await media.renameMedia(from, target);

      await ctx.storage.updateReferences(edits, `rename ${from} to ${target}`);

      return { ...ok, path: target };
    },
  ),

  /**
   * Points the draft's references to an object-store file at its replacement, uploaded beside it,
   * the original staying for whatever else still uses it until cleanup trashes it.
   */
  replaceMedia: op(
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema, ...scanned.shape }),
    async (ctx, { library, from, to, ...scan }) => {
      if (isTransactionalMedia(library))
        refuse("A repository file is replaced by uploading over it.");

      const file = { library, path: from };

      await assertSiteMediaEditable(file);
      await Promise.all([assertInLibrary(ctx, file), assertInLibrary(ctx, { library, path: to })]);

      const edits = await renameEdits(ctx, file, to, scan);

      await ctx.storage.updateReferences(edits, `replace ${from} with ${to}`);

      return ok;
    },
  ),

  /** The caller checks that nothing references the file, see `shared/reference-scan`. */
  deleteMedia: op(mediaFile.extend({ revisions }), async (ctx, { revisions, ...file }) => {
    await assertSiteMediaEditable(file);
    await assertInLibrary(ctx, file);
    await assertUnmoved(ctx, revisions, isLive(file));
    await ctx.media(file.library).deleteMedia(file.path);

    return ok;
  }),

  /**
   * Moves object-store files past the grace period, which the caller found no content to mention,
   * into the trash. Refused where any source moved since that scan, `revisions` naming what it read.
   * Offered to the media view alone, like the trash itself.
   */
  trashUnusedMedia: op(
    z.object({
      library,
      paths: z.array(mediaPathSchema).min(1).max(TRASH_BATCH),
      revisions,
    }),
    async (ctx, { library, paths, revisions }) => {
      if (isTransactionalMedia(library)) refuse("A repository file is deleted in the changeset.");

      await assertUnmoved(ctx, revisions, true);

      const media = ctx.media(library);
      const cutoff = Date.now() - UNUSED_GRACE_MS;
      const [held, isSiteMedia] = await Promise.all([
        media.headMedia?.(paths),
        loadSiteMediaHook(),
      ]);
      // A file without a write time is never old enough.
      const trashed = [...(held ?? [])].flatMap(([path, modified]) =>
        modified !== undefined && modified < cutoff && !isSiteMedia?.({ library, path })
          ? [path]
          : [],
      );

      await inParallel(trashed, (path) => media.deleteMedia(path));

      return { trashed };
    },
  ),

  /** The deletions still undoable, none for a library without a trash. */
  listTrash: op(z.object({ library }), async (ctx, input) => {
    const media = ctx.media(input.library);

    return media instanceof ObjectStoreLibrary ? media.listTrash() : [];
  }),

  restoreMedia: op(z.object({ library, id: z.string() }), async (ctx, { library, id }) => {
    await trashOf(ctx.media(library)).restoreMedia(id);

    return ok;
  }),

  /** Deleting for good, offered to the media view alone and not among the assistant's tools. */
  purgeTrash: op(z.object({ library, id: z.string() }), async (ctx, { library, id }) => {
    await trashOf(ctx.media(library)).purgeTrash(id);

    return ok;
  }),

  /**
   * The texts of one batch of content, only those which may mention one of `targets` where given,
   * which the caller parses, see `shared/reference-scan`.
   */
  scanReferences: op(
    scanBatch.extend({
      targets: z
        .array(z.union([mediaFile, entryRef]))
        .min(1)
        .max(DETAIL_BATCH)
        .optional(),
    }),
    async (ctx, { targets, ...at }) => {
      // An entry no schema can reference needs no scan, so a broken collection elsewhere cannot block its rename.
      if (targets?.every((target) => !isMedia(target) && !referable.has(target.collection))) {
        const revision = await scanReader(ctx, at.source).revision();

        return { total: 0, revision, sources: [], files: [] };
      }

      const live = targets ? targets.some(isLive) : hasLiveLibrary;
      const { reader, entries, batch } = await sourceBatch(ctx, at, live);

      return { ...batch, files: await scanTexts(reader, entries, targets) };
    },
  ),
};

/** What one operation of a batch answers with, a failure carrying the code the admin branches on. */
export type OperationResult = { ok: true; data: unknown } | { ok: false; error: Failure };

type Operations = typeof operations;
export type OperationName = keyof Operations;
export type OperationInput<K extends OperationName> = NonNullable<Operations[K]["input"]>;
export type OperationOutput<K extends OperationName> = Awaited<ReturnType<Operations[K]["run"]>>;

/** One operation as a host performs it, the admin's batched RPC client or a `dispatch` bound to a context. */
export type CmsCall = <K extends OperationName>(
  op: K,
  input: OperationInput<K>,
) => Promise<OperationOutput<K>>;

/** Own keys only, so no property of `Object.prototype` is an operation. */
const isOperation = (name: string): name is OperationName => Object.hasOwn(operations, name);

/** Runs one named operation, async so a schema rejection reaches the caller like a backend failure. */
export function dispatch<K extends OperationName>(
  ctx: RequestContext,
  name: K,
  input: OperationInput<K>,
): Promise<OperationOutput<K>>;
export function dispatch(ctx: RequestContext, name: string, input: unknown): Promise<unknown>;
export async function dispatch(
  ctx: RequestContext,
  name: string,
  input: unknown,
): Promise<unknown> {
  if (!isOperation(name)) throw new HttpError(`Unknown operation: ${name}`, "notFound");

  return operations[name].run(ctx, input);
}
