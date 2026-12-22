/**
 * Everything the CMS can do. No operation accepts an arbitrary repository path, ref or
 * provider parameter. The typed client and the assistant's tools are projections of this registry.
 */
import { z } from "astro/zod";
import { client, components, loadSiteMediaHook } from "virtual:astronaut-cms/server";
import { componentEntries } from "@/shared/component-lookup";
import { referencedCollections, referenceSchema } from "@/shared/entry-references";
import { collectionEnum } from "@/shared/collection-schema";
import {
  ALL_FORMATS,
  DEFAULT_SORT,
  DEPLOYMENT_TARGETS,
  entryTitle,
  orderEntries,
  type EntryMeta,
} from "@/shared/types";
import {
  ContentValidationError,
  diagnostic,
  zodDiagnostics,
  type Diagnostic,
} from "@/shared/diagnostics";
import {
  blockingReferences,
  describeReference,
  isMedia,
  referencesTo,
  targetKey,
  type ReferenceIndex,
  type Target,
} from "@/shared/references";
import { referenceIndex, scanEntries, type DraftScan } from "@/server/references";
import { renamed, rewriteEntry } from "@/server/rewrite";
import { inParallel } from "@/shared/parallel";
import { reviewChange } from "@/server/change-review";
import { validateReorder } from "@/server/validation";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/errors";
import { entryMemo } from "@/server/entry-memo";
import {
  keepsTrash,
  type EntryEdit,
  type MediaBackend,
  type MediaTrash,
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

/** Whether a change to `target` reaches the live site at once, outside the changeset. */
const isLive = (target: Target): boolean =>
  isMedia(target) && !isTransactionalMedia(target.library);

/** Whether any library writes outside the changeset, which is what the published scan is for. */
const hasLiveLibrary = mediaLibraries(client.media).some((id) => !isTransactionalMedia(id));

/** The collections a field or component prop can declare a reference to, all a scan can find. */
const referable = new Set(
  [
    ...Object.values(client.collections).map((col) => col.schema),
    ...componentEntries(components).map(([, def]) => def.props),
  ].flatMap((schema) => {
    const references = schema && referenceSchema(schema);

    return references ? referencedCollections(references) : [];
  }),
);

/** Every other editor's draft, scanned. */
async function scanDrafts(ctx: RequestContext): Promise<DraftScan[]> {
  return inParallel(await ctx.drafts(), async ({ login, reader }) => ({
    login,
    entries: await scanEntries(reader),
  }));
}

/**
 * The draft's references, and the published content's and every other draft's where they decide
 * an action on `target`, every target without one. An entry no schema can reference needs no scan.
 */
async function findReferences(ctx: RequestContext, target?: Target): Promise<ReferenceIndex> {
  if (target && !isMedia(target) && !referable.has(target.collection)) return {};

  const live = target ? isLive(target) : hasLiveLibrary;
  // The draft first, so the other scans read only the contents that differ from it.
  const draft = await scanEntries(ctx.storage);
  const [published, drafts] = await Promise.all([
    live ? scanEntries(ctx.published()) : [],
    live ? scanDrafts(ctx) : [],
  ]);

  return referenceIndex(draft, published, isLive, drafts);
}

/** Refuses to delete `target` while references block it, see {@link blockingReferences}. */
async function assertUnreferenced(ctx: RequestContext, target: Target): Promise<void> {
  const index = await findReferences(ctx, target);
  const blocking = blockingReferences(target, referencesTo(index, target));

  if (blocking.length === 0) return;

  const name = isMedia(target) ? `"${target.path}"` : `${target.collection}/${target.id}`;

  refuse(
    `${name} is still referenced by ${blocking.map(describeReference).join(", ")}. Update them first.`,
  );
}

/** The draft's entries declaring a reference to `from`, rewritten to name `to`. A textual mention is left as it is. */
async function renameEdits(ctx: RequestContext, from: Target, to: string): Promise<EntryEdit[]> {
  // As in `findReferences`, so a broken collection elsewhere cannot block the rename.
  if (!isMedia(from) && !referable.has(from.collection)) return [];

  const target = targetKey(from);
  // A source file is only ever mentioned in, so none is a referrer.
  const referrers = (await scanEntries(ctx.storage)).flatMap(({ entry, mentions }) =>
    "format" in entry &&
    mentions.some((mention) => mention.declared && targetKey(mention.target) === target)
      ? [entry]
      : [],
  );
  // Read in bulk where that names versions, so however many reference it stay within the host's subrequest limit.
  const entries = await ctx.storage.readEntries(referrers, true);

  return referrers.flatMap(({ collection }, index) => {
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

function trashOf(media: MediaBackend): MediaTrash {
  if (!keepsTrash(media)) {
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

/** Points the draft's references to `from` at `to`, another file of the same library. */
async function repoint(
  ctx: RequestContext,
  from: MediaLocation,
  to: string,
  message: string,
): Promise<void> {
  const edits = await renameEdits(ctx, from, to);

  if (edits.length > 0) await ctx.storage.updateReferences(edits, message);
}

/**
 * How long cleanup spares an object-store file since its upload, covering one whose entry is not saved yet.
 * It is no measure of when content stopped using the file, so a rollback may need it restored from the trash.
 */
const UNUSED_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Files one cleanup trashes, each a copy and a delete, leaving most of the 50 subrequests of the smallest host to the scan. */
const TRASH_BATCH = 8;

export async function assertSiteMediaEditable(file: MediaLocation): Promise<void> {
  const isSiteMedia = await loadSiteMediaHook();

  if (isSiteMedia?.(file)) refuse(`"${file.path}" is used directly by the site.`);
}

/** What a listing reads off an entry's contents. One that does not parse keeps its listed title and sorts last, rather than hiding the collection. */
const listedFields = entryMemo((entry, content) => {
  const col = client.collections[entry.collection];

  return content
    ? {
        title: entryTitle(content.data, col),
        value: col?.sort.by === "field" ? content.data[col.sort.field] : undefined,
      }
    : { title: entry.title, value: undefined };
});

/** A collection's entries in its order. A field order or a title field needs every entry read. */
async function listInOrder(ctx: RequestContext, collection: string): Promise<EntryMeta[]> {
  const entries = await ctx.storage.listEntries(collection);
  const col = client.collections[collection];
  const sort = col?.sort ?? DEFAULT_SORT;
  const values = new Map<string, unknown>();
  const listed = entries.map(({ id, path, format, title }) => ({
    id,
    collection,
    path,
    format,
    title,
  }));

  if (sort.by === "field" || (col?.titleField && col.loaderType === "glob")) {
    const fields = await listedFields(ctx.storage, entries);

    for (const [index, entry] of listed.entries()) {
      entry.title = fields[index]?.title;
      values.set(entry.id, fields[index]?.value);
    }
  }

  return orderEntries(
    listed,
    sort,
    (entry) => values.get(entry.id),
    listed.map((entry) => entry.id),
  );
}

export const operations = {
  listEntries: op(z.object({ collection }), (ctx, input) => listInOrder(ctx, input.collection)),

  getEntry: op(entryRef, (ctx, { collection, id }) => ctx.storage.getEntry(collection, id)),

  /** Answers with the new version, so the editor can save again without re-reading. */
  saveEntry: op(entryRef.extend({ entry: saveRequest }), async (ctx, { collection, id, entry }) => {
    const version = await ctx.storage.saveEntry(collection, id, entry);

    return { ...ok, ...(version && { version }) };
  }),

  /** Refused while another entry references it, which the deletion would break. */
  deleteEntry: op(entryRef.extend({ expectedVersion }), async (ctx, input) => {
    await assertUnreferenced(ctx, { collection: input.collection, id: input.id });
    await ctx.storage.deleteEntry(input.collection, input.id, input.expectedVersion);

    return ok;
  }),

  /** Updates every reference to the entry in the same commit. */
  renameEntry: op(
    rename.extend({ expectedVersion }),
    async (ctx, { collection, id, newId, expectedVersion }) => {
      const edits = await renameEdits(ctx, { collection, id }, newId);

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

  discard: op(z.object({ digest: z.string() }), async (ctx, input) => {
    await ctx.storage.discard(input.digest);

    return ok;
  }),

  // --- Media ---------------------------------------------------------------

  listMedia: op(z.object({ library }), async (ctx, input) =>
    (await ctx.media(input.library).listMedia()).toSorted((a, b) => a.path.localeCompare(b.path)),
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
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema }),
    async (ctx, { library, from, to }) => {
      const file = { library, path: from };

      await assertSiteMediaEditable(file);
      await assertInLibrary(ctx, file);

      if (isTransactionalMedia(library)) {
        const edits = await renameEdits(ctx, file, to);

        await ctx.storage.updateReferences(edits, `Rename ${from} to ${to}`, { from, to });

        return { ...ok, path: to };
      }

      const media = ctx.media(library);
      // Hashed anew, since a name can look like it carries a hash it does not.
      const target = hashedMediaPath(to, await storedSha256(media, from));

      await media.renameMedia(from, target);
      await repoint(ctx, file, target, `Rename ${from} to ${target}`);

      return { ...ok, path: target };
    },
  ),

  /**
   * Points the draft's references to an object-store file at its replacement, uploaded beside it,
   * the original staying for whatever else still uses it until cleanup trashes it.
   */
  replaceMedia: op(
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema }),
    async (ctx, { library, from, to }) => {
      if (isTransactionalMedia(library))
        refuse("A repository file is replaced by uploading over it.");

      const file = { library, path: from };

      await assertSiteMediaEditable(file);
      await Promise.all([assertInLibrary(ctx, file), assertInLibrary(ctx, { library, path: to })]);
      await repoint(ctx, file, to, `Replace ${from} with ${to}`);

      return ok;
    },
  ),

  /** Refused while content references the file, in the published content and every other draft too for an object store. */
  deleteMedia: op(mediaFile, async (ctx, file) => {
    await assertSiteMediaEditable(file);
    await assertInLibrary(ctx, file);
    await assertUnreferenced(ctx, file);
    await ctx.media(file.library).deleteMedia(file.path);

    return ok;
  }),

  /**
   * Moves every object-store file past the grace period that neither content, any draft nor the site's own code
   * uses into the trash, a batch at a time, answering with their paths and how many remain.
   * Offered to the media view alone, like the trash itself.
   */
  trashUnusedMedia: op(z.object({ library }), async (ctx, { library }) => {
    if (isTransactionalMedia(library)) refuse("A repository file is deleted in the changeset.");

    const media = ctx.media(library);
    const cutoff = Date.now() - UNUSED_GRACE_MS;
    // A file without a write time, such as one of the dev directory, is never old enough.
    const old = (await media.listMedia()).filter(
      ({ modified }) => modified !== undefined && modified < cutoff,
    );

    // The scan reads every draft, so it waits for a file it could decide.
    if (old.length === 0) return { trashed: [], remaining: 0 };

    const [index, isSiteMedia] = await Promise.all([findReferences(ctx), loadSiteMediaHook()]);
    const unused = old.filter(
      ({ path }) =>
        referencesTo(index, { library, path }).length === 0 && !isSiteMedia?.({ library, path }),
    );

    const batch = unused.slice(0, TRASH_BATCH);

    await inParallel(batch, ({ path }) => media.deleteMedia(path));

    return { trashed: batch.map(({ path }) => path), remaining: unused.length - batch.length };
  }),

  /** The deletions still undoable, none for a library without a trash. */
  listTrash: op(z.object({ library }), async (ctx, input) => {
    const media = ctx.media(input.library);

    return keepsTrash(media) ? media.listTrash() : [];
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

  /** What reaches each library file and entry, so the admin can show it before an action. */
  getReferences: op(none, (ctx) => findReferences(ctx)),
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
export async function dispatch(
  ctx: RequestContext,
  name: string,
  input: unknown,
): Promise<unknown> {
  if (!isOperation(name)) throw new HttpError(`Unknown operation: ${name}`, "notFound");

  return operations[name].run(ctx, input);
}
