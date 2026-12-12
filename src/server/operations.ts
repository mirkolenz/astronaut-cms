/**
 * Everything the CMS can do, and the security boundary: no operation takes a repository path, ref or
 * provider parameter. The typed client and the assistant's tools are projections of this registry.
 */
import { z } from "astro/zod";
import { client, components } from "virtual:astronaut-cms/server";
import { componentEntries } from "@/shared/component-lookup";
import { referencedCollections, referenceSchema } from "@/shared/entry-references";
import { collectionEnum } from "@/shared/collection-schema";
import {
  ALL_FORMATS,
  DEFAULT_SORT,
  DEPLOYMENT_TARGETS,
  entryFilePath,
  orderEntries,
  type EntryMeta,
} from "@/shared/types";
import {
  ContentValidationError,
  diagnostic,
  diagnosticPath,
  type Diagnostic,
} from "@/shared/diagnostics";
import {
  blockingReferences,
  describeReference,
  isMedia,
  referencesTo,
  targetKey,
  type ReferenceAction,
  type ReferenceIndex,
  type Target,
} from "@/shared/references";
import { referenceIndex, scanEntries } from "@/server/references";
import { rebased, renamed, rewriteEntry } from "@/server/rewrite";
import { inParallel } from "@/server/parallel";
import { validateReorder } from "@/server/validation";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/errors";
import type { EntryEdit } from "@/server/storage/types";
import type { Failure } from "@/shared/errors";
import { isTransactionalMedia, mediaLibraries, type MediaLocation } from "@/shared/media";

/**
 * One operation: a schema for what the caller may send and a handler that runs
 * with the request's context.
 *
 * The input *type* is a phantom, so the browser can type a call from this
 * module's type alone without importing any of it. The schema is kept as a value
 * beside it because it describes the operation to something that has no types at
 * all: it is what an MCP adapter would publish as a tool's input schema.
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

      // Reported as findings rather than as a Zod dump: the assistant reads
      // these back to correct itself, and the editor reads them in a dialog.
      if (!parsed.success) {
        throw new ContentValidationError(
          parsed.error.issues.map((issue) => diagnostic(issue.message, diagnosticPath(issue.path))),
        );
      }

      return handler(ctx, parsed.data);
    },
  };
}

const ok = { ok: true } as const;

const none = z.object({});

const collection = collectionEnum(client.collections);

const entryRef = z.object({ collection, id: z.string() });

/**
 * The version the caller read, echoed back so a write cannot silently discard
 * one that landed in between. Opaque here: it is handed straight to the backend,
 * which compares it, so nothing in between ever treats it as a ref.
 */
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
  isMedia(target) && !isTransactionalMedia(client.media, target.library);

/** Whether any library writes outside the changeset, which is what the published scan is for. */
const hasLiveLibrary = mediaLibraries(client.media).some(
  (id) => !isTransactionalMedia(client.media, id),
);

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

/**
 * The draft's references, and the published content's where they decide an action on `target`,
 * every target without one. An entry no schema can reference needs no scan.
 */
async function findReferences(ctx: RequestContext, target?: Target): Promise<ReferenceIndex> {
  if (target && !isMedia(target) && !referable.has(target.collection)) return {};

  const live = target ? isLive(target) : hasLiveLibrary;
  const [draft, published] = await Promise.all([
    scanEntries(ctx.storage, `draft:${ctx.session.login}`),
    live ? scanEntries(ctx.published(), "published") : [],
  ]);

  return referenceIndex(draft, published, isLive);
}

/** Refuses `action` on `target` while references block it, see {@link blockingReferences}. */
function assertUnblocked(target: Target, index: ReferenceIndex, action: ReferenceAction): void {
  const blocking = blockingReferences(target, referencesTo(index, target), action);

  if (blocking.length === 0) return;

  const name = isMedia(target) ? `"${target.path}"` : `${target.collection}/${target.id}`;
  const list = blocking.map(describeReference).join(", ");

  refuse(
    action === "delete"
      ? `${name} is still referenced by ${list}. Update them first.`
      : `${name} is used by the published site through ${list}. Publish content that no longer references it first.`,
  );
}

async function assertUnreferenced(ctx: RequestContext, target: Target): Promise<void> {
  assertUnblocked(target, await findReferences(ctx, target), "delete");
}

/**
 * The entries declaring a reference to `from`, rewritten to name `to`, a new id
 * or path, for the rename to commit along with itself. A textual mention is
 * left as it is, the admin lists it as one the rename breaks.
 */
async function renameEdits(ctx: RequestContext, from: Target, to: string): Promise<EntryEdit[]> {
  const index = await findReferences(ctx, from);

  assertUnblocked(from, index, "rename");

  // Unblocked, so every reference is the draft's. One edit per entry, however often it names `from`.
  const referrers = new Map(
    referencesTo(index, from)
      .filter((reference) => reference.declared)
      .map((reference) => [
        targetKey({ collection: reference.collection, id: reference.entryId }),
        reference,
      ]),
  );
  const edits = await inParallel([...referrers.values()], async ({ collection, entryId }) => {
    const col = client.collections[collection];

    if (!col) return null;

    const entry = await ctx.storage.getEntry(collection, entryId);

    return rewriteEntry(col, entry, renamed(from, to, entry.path));
  });

  return edits.filter((edit) => edit !== null);
}

/**
 * `edits` with the renamed entry's relative library references re-based onto the
 * file it moves to, which they would otherwise miss from another directory.
 */
async function withMovedEntry(
  ctx: RequestContext,
  { collection, id }: { collection: string; id: string },
  newId: string,
  edits: EntryEdit[],
): Promise<EntryEdit[]> {
  const col = client.collections[collection];

  if (!col) return edits;

  const own = edits.find((edit) => edit.collection === collection && edit.id === id);
  const entry = own ?? (await ctx.storage.getEntry(collection, id));
  const moved = rewriteEntry(
    col,
    entry,
    rebased(entry.path, entryFilePath(col, newId, entry.format)),
  );

  return moved ? [...edits.filter((edit) => edit !== own), moved] : edits;
}

function assertValid(diagnostics: Diagnostic[]): void {
  if (diagnostics.length > 0) throw new ContentValidationError(diagnostics);
}

/** The single-finding form, which is what every guard below reports. */
function refuse(message: string): never {
  throw new ContentValidationError([diagnostic(message)]);
}

/**
 * The path names a file the library actually holds. Both callers are about to
 * act on it destructively, and "no such key" from a store reads as a failure
 * rather than as the correctable mistake it usually is.
 */
async function assertInLibrary(
  ctx: RequestContext,
  { library, path }: MediaLocation,
): Promise<void> {
  if ((await ctx.media(library).existingMedia([path])).has(path)) return;

  refuse(`"${path}" is not in the ${library} media library. Use a path listMedia reports.`);
}

/**
 * A collection's entries in its order, so no client sorts them again. A field
 * order needs every entry read, and a file() collection lists in file order.
 */
async function listInOrder(ctx: RequestContext, collection: string): Promise<EntryMeta[]> {
  const entries = await ctx.storage.listEntries(collection);
  const sort = client.collections[collection]?.sort ?? DEFAULT_SORT;
  const values = new Map<string, unknown>();

  if (sort.by === "field") {
    await inParallel(entries, async (entry) => {
      values.set(entry.id, (await ctx.storage.readEntry(entry)).data[sort.field]);
    });
  }

  return orderEntries(
    entries,
    sort,
    (entry) => values.get(entry.id),
    entries.map((entry) => entry.id),
  );
}

export const operations = {
  // --- Entries -------------------------------------------------------------

  // Without the blob a listing names, which is the server's to compare and nobody's to read.
  listEntries: op(z.object({ collection }), async (ctx, input) =>
    (await listInOrder(ctx, input.collection)).map(
      ({ id, collection, format, path }): EntryMeta => ({ id, collection, format, path }),
    ),
  ),

  getEntry: op(entryRef, (ctx, { collection, id }) => ctx.storage.getEntry(collection, id)),

  /**
   * Answers with the entry's new version rather than a bare acknowledgement, so
   * the editor that saved can save again without re-reading: without it, its
   * next write would carry the version from before this one and be refused as
   * stale.
   */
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
      const entry = { collection, id };
      const edits = await withMovedEntry(ctx, entry, newId, await renameEdits(ctx, entry, newId));

      await ctx.storage.renameEntry(collection, id, newId, expectedVersion, edits);

      return ok;
    },
  ),

  /**
   * No `expectedVersion`: the copy lands at an id nothing has read, so there is
   * no version a caller could honestly name. What a duplicate has to be safe
   * against is an occupied destination, which the backend checks. (A rename is
   * the case where one *is* meaningful, and it carries its own.)
   */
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

  getStatus: op(none, (ctx) => ctx.storage.getStatus()),
  getDeployment: op(z.object({ target: z.enum(DEPLOYMENT_TARGETS) }), (ctx, input) =>
    ctx.storage.getDeployment(input.target),
  ),

  buildBranch: op(none, async (ctx) => {
    await ctx.storage.buildBranch();

    return ok;
  }),
  getChanges: op(none, (ctx) => ctx.storage.getChanges()),

  // The digest names the changeset the editor reviewed, so anything written
  // after the review, by an agent or another tab, blocks the publish.
  publish: op(z.object({ digest: z.string() }), async (ctx, input) => {
    await ctx.storage.publish(input.digest);

    return ok;
  }),

  update: op(none, async (ctx) => {
    await ctx.storage.update();

    return ok;
  }),

  discard: op(none, async (ctx) => {
    await ctx.storage.discard();

    return ok;
  }),

  // --- Media ---------------------------------------------------------------

  listMedia: op(z.object({ library }), async (ctx, input) =>
    (await ctx.media(input.library).listMedia()).toSorted((a, b) => a.path.localeCompare(b.path)),
  ),

  beginUpload: op(
    mediaFile.extend({
      size: z.number().int().nonnegative(),
      overwrite: z.boolean().default(false),
    }),
    async (ctx, { library, path, size, overwrite }) =>
      ctx.media(library).beginUpload(path, size, overwrite),
  ),

  /**
   * Within one library, every reference updated. The repository library moves the file in that
   * commit, another moves it first and back again where its references cannot follow.
   */
  renameMedia: op(
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema }),
    async (ctx, { library, from, to }) => {
      const file = { library, path: from };

      await assertInLibrary(ctx, file);

      const edits = await renameEdits(ctx, file, to);
      // Not `isTransactionalMedia`, which a dev run's object store in the working tree is too.
      const repo = library === "repo";

      if (!repo) await ctx.media(library).renameMedia(from, to);

      try {
        await ctx.storage.updateReferences(
          edits,
          `Rename ${from} to ${to}`,
          repo ? { from, to } : undefined,
        );
      } catch (error) {
        if (!repo) await ctx.media(library).renameMedia(to, from);

        throw error;
      }

      return ok;
    },
  ),

  /** Refused while content references the file, in the published content too for an object store. */
  deleteMedia: op(mediaFile, async (ctx, file) => {
    await assertInLibrary(ctx, file);
    await assertUnreferenced(ctx, file);
    await ctx.media(file.library).deleteMedia(file.path);

    return ok;
  }),

  /**
   * The deletions still undoable. A repository library answers with none, so the
   * admin can ask unconditionally and show a trash only where there is one.
   */
  listTrash: op(z.object({ library }), async (ctx, input) => ctx.media(input.library).listTrash()),

  restoreMedia: op(z.object({ library, id: z.string() }), async (ctx, { library, id }) => {
    await ctx.media(library).restoreMedia(id);

    return ok;
  }),

  /**
   * Deleting for good, which is the one media call nothing undoes. Offered to
   * the media view alone: the assistant's tools are enumerated by hand, and this
   * is not among them.
   */
  purgeTrash: op(z.object({ library, id: z.string() }), async (ctx, { library, id }) => {
    await ctx.media(library).purgeTrash(id);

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

/**
 * One operation, as whoever is hosting a projection of this registry performs
 * it: the admin's batched RPC client in the browser, a `dispatch` bound to a
 * request context on the server. Declared here beside the input and output
 * types, so a projection needs this module's types and nothing else.
 */
export type CmsCall = <K extends OperationName>(
  op: K,
  input: OperationInput<K>,
) => Promise<OperationOutput<K>>;

/**
 * Runs one named operation. The name is checked against the registry's own keys
 * rather than looked up directly, so no property of `Object.prototype` can be
 * reached as an operation.
 */
export async function dispatch(
  ctx: RequestContext,
  name: string,
  input: unknown,
): Promise<unknown> {
  if (!Object.hasOwn(operations, name)) {
    throw new HttpError(`Unknown operation: ${name}`, "notFound");
  }

  // `async` so a schema rejection reaches the caller the same way a backend
  // failure does, rather than throwing out of the call itself.
  return operations[name as OperationName].run(ctx, input);
}
