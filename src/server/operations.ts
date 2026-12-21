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
  type ReferenceAction,
  type ReferenceIndex,
  type Target,
} from "@/shared/references";
import { referenceIndex, scanEntries } from "@/server/references";
import { renamed, rewriteEntry } from "@/server/rewrite";
import { inParallel } from "@/server/parallel";
import { reviewChange } from "@/server/change-review";
import { validateReorder } from "@/server/validation";
import type { RequestContext } from "@/server/context";
import { HttpError, parsable } from "@/server/errors";
import type { EntryEdit } from "@/server/storage/types";
import type { Failure } from "@/shared/errors";
import { isTransactionalMedia, mediaLibraries, type MediaLocation } from "@/shared/media";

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

/** The entries declaring a reference to `from`, rewritten to name `to`. A textual mention is left as it is. */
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

function assertValid(diagnostics: Diagnostic[]): void {
  if (diagnostics.length > 0) throw new ContentValidationError(diagnostics);
}

/** The single-finding form, which is what every guard below reports. */
function refuse(message: string): never {
  throw new ContentValidationError([diagnostic(message)]);
}

/** The path names a file the library holds, since "no such key" from a store reads as a failure rather than a mistake. */
async function assertInLibrary(
  ctx: RequestContext,
  { library, path }: MediaLocation,
): Promise<void> {
  if ((await ctx.media(library).existingMedia([path])).has(path)) return;

  refuse(`"${path}" is not in the ${library} media library. Use a path listMedia reports.`);
}

export async function assertSiteMediaEditable(file: MediaLocation): Promise<void> {
  const isSiteMedia = await loadSiteMediaHook();

  if (isSiteMedia?.(file)) refuse(`"${file.path}" is used directly by the site.`);
}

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
    await inParallel(listed, async (entry) => {
      // An entry that does not parse keeps its listed title and sorts last, rather than hiding the collection.
      const content = await parsable(ctx.storage.readEntry(entry));

      if (!content) return;

      if (col) entry.title = entryTitle(content.data, col);
      if (sort.by === "field") values.set(entry.id, content.data[sort.field]);
    });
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

  beginUpload: op(
    mediaFile.extend({
      size: z.number().int().nonnegative(),
      overwrite: z.boolean().default(false),
    }),
    async (ctx, { library, path, size, overwrite }) => {
      if (overwrite) await assertSiteMediaEditable({ library, path });

      return ctx.media(library).beginUpload(path, size, overwrite);
    },
  ),

  /**
   * Within one library, every reference updated. The repository library moves the file in that
   * commit, another moves it first and back again where its references cannot follow.
   */
  renameMedia: op(
    z.object({ library, from: mediaPathSchema, to: mediaPathSchema }),
    async (ctx, { library, from, to }) => {
      const file = { library, path: from };

      await assertSiteMediaEditable(file);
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
    await assertSiteMediaEditable(file);
    await assertInLibrary(ctx, file);
    await assertUnreferenced(ctx, file);
    await ctx.media(file.library).deleteMedia(file.path);

    return ok;
  }),

  /** The deletions still undoable, none for a repository library. */
  listTrash: op(z.object({ library }), async (ctx, input) => ctx.media(input.library).listTrash()),

  restoreMedia: op(z.object({ library, id: z.string() }), async (ctx, { library, id }) => {
    await ctx.media(library).restoreMedia(id);

    return ok;
  }),

  /** Deleting for good, offered to the media view alone and not among the assistant's tools. */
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
