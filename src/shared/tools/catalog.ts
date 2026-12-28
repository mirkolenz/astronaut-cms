/**
 * The tools, each a single call into the server's operation registry, bound by the same rules as the UI.
 * A refusal the content caused comes back as a result the agent can correct, a real failure as a failed call.
 * Nothing publishes and a deletion of what is still referenced is refused, which keeps the catalog safe.
 */
import { z } from "astro/zod";
import {
  collectionDataSchema,
  collectionEnum,
  collectionPatchSchema,
} from "@/shared/collection-schema";
import { componentEntries } from "@/shared/component-lookup";
import { ContentValidationError } from "@/shared/diagnostics";
import { nonEmpty } from "@/shared/field-schema";
import { mediaLibraries, mediaRef } from "@/shared/media";
import { unexposable } from "@/shared/tools/exposable";
import {
  entryFormats,
  fixedIds,
  isDataFormat,
  type CollectionManifestEntry,
  type SaveEntryRequest,
} from "@/shared/types";
import { errorCode, errorMessage, type ErrorCode } from "@/shared/errors";
import { titledEntries } from "@/shared/entry-listing";
import { assertUnreferenced, renameEntry, renameMedia } from "@/shared/reference-scan";
import { componentDetails } from "@/shared/tools/components";
import { contentModel } from "@/shared/tools/content-model";
import {
  defineTool,
  entryToolName,
  type CmsCall,
  type CmsToolSet,
  type EntryTool,
  type ToolContext,
} from "@/shared/tools/types";

const entryId = z.string().describe('Id of an entry, as listEntries reports it (e.g. "about").');

// One passage of a text, replaced. No line ranges, since lines shift with
// every edit and the agent would be counting in a text it last saw before them.
const textEdit = z.object({
  find: z
    .string()
    .min(1)
    .describe(
      "Exact text to replace, which must occur exactly once. Include surrounding text to make it unique.",
    ),
  replace: z.string().describe("Text to put in its place."),
});

const bodyEdit = textEdit
  .describe("One edit to the markdown body, replacing a passage that occurs exactly once.")
  .optional();

const version = z
  .string()
  .describe(
    "The `version` getEntry or the last write of this entry returned, or listEntries where it answers with one. A write is refused when the entry changed since.",
  );

const PAGE_SIZE = 100;

const page = {
  offset: z
    .int()
    .min(0)
    .default(0)
    .describe("Items to skip, the `nextOffset` of the previous page."),
  limit: z.int().min(1).max(PAGE_SIZE).default(PAGE_SIZE).describe("Most items to return."),
};

interface Page<T> {
  items: T[];
  total: number;
  /** Where the next page starts, absent on the last one. */
  nextOffset?: number;
}

function paginate<T>(items: T[], { offset, limit }: { offset: number; limit: number }): Page<T> {
  const next = offset + limit;

  return {
    items: items.slice(offset, next),
    total: items.length,
    ...(next < items.length && { nextOffset: next }),
  };
}

/** A refusal the agent can correct, which {@link guarded} returns as the tool's result. */
class RefusalError extends Error {}

/** Rethrows a failure with `code` as a {@link RefusalError} saying `message`. */
const refuseAs =
  (code: ErrorCode, message: string) =>
  (error: unknown): never => {
    throw errorCode(error) === code ? new RefusalError(message) : error;
  };

const STALE =
  "The entry changed since you read it. Read it again with getEntry and retry with its current version.";

const ORDER_STALE =
  "The collection changed since you listed it. List it again with listEntries and retry with its current version.";

const SOURCE_STALE =
  "The file changed since you read it. Read it again with readSource and retry with its current version.";

type TextEdit = z.infer<typeof textEdit>;

/** Merges a partial patch into existing data: provided fields are set, `null` removes one, and absent fields stay. */
function applyDataPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...current };

  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (value !== undefined) result[key] = value;
  }

  return result;
}

/** Applies an optional edit to a body or a file, or refuses with why it cannot, so the agent can retry. */
function applyEdit(text: string, edit: TextEdit | undefined): string {
  if (!edit) return text;

  const at = text.indexOf(edit.find);

  if (at === -1) {
    throw new RefusalError(
      "The text to replace was not found. Copy it exactly from the text as you last read it.",
    );
  }

  if (text.includes(edit.find, at + 1)) {
    throw new RefusalError(
      "The text to replace occurs more than once. Include more surrounding text so it matches exactly once.",
    );
  }

  return text.slice(0, at) + edit.replace + text.slice(at + edit.find.length);
}

/** Refusals turned into results once for the whole catalog, so no tool can forget to. */
function guarded(tools: CmsToolSet): CmsToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        ...tool,
        execute: async (input: unknown) => {
          try {
            return await tool.execute(input);
          } catch (error) {
            if (
              error instanceof ContentValidationError ||
              error instanceof RefusalError ||
              errorCode(error) === "staleReferences"
            ) {
              return { error: errorMessage(error) };
            }

            throw error;
          }
        },
      },
    ]),
  );
}

/**
 * The tools of the source collections, whose files are read and written as
 * text, since only the site's parser knows their entries.
 */
function createSourceTools(call: CmsCall, names: string[]): CmsToolSet {
  const collection = z
    .enum(names)
    .describe("Name of a source collection, as getContentModel marks it.");
  const version = z
    .string()
    .optional()
    .describe(
      "The `version` readSource or the last write of this file returned, omitted only where readSource returned null, for a file that does not exist yet. A write is refused when the file changed since.",
    );

  /** The file rewritten from its current text, only where it is still at the version the agent read. */
  const writeAt = async (
    name: string,
    expected: string | undefined,
    rewrite: (current: string) => string,
  ) => {
    const current = await call("getSource", { collection: name });

    if (current.version !== (expected ?? null)) throw new RefusalError(SOURCE_STALE);

    return call("saveSource", {
      collection: name,
      content: rewrite(current.content),
      expectedVersion: current.version,
    }).catch(refuseAs("staleVersion", SOURCE_STALE));
  };

  return {
    readSource: defineTool({
      title: "Read a source file",
      description:
        "Read the whole file of a source collection as text, with the `version` a write to it has to carry. A source collection is one file in a format of the site's own, such as BibTeX, whose entries only the site's parser reads, so listEntries and the entry tools do not apply to it.",
      inputSchema: z.object({ collection }),
      annotations: { readOnly: true, untrustedOutput: true },
      execute: ({ collection: name }) => call("getSource", { collection: name }),
    }),

    writeSource: defineTool({
      title: "Write a source file",
      description:
        "Replace the whole file of a source collection with `content`, at the `version` readSource returned. Only the site's build checks the file with its own parser, so keep its format intact. Use editSource to change a part of it.",
      inputSchema: z.object({
        collection,
        version,
        content: z.string().describe("Complete text of the file, replacing whatever is there."),
      }),
      execute: ({ collection: name, version, content }) => writeAt(name, version, () => content),
    }),

    editSource: defineTool({
      title: "Edit a source file",
      description:
        "Replace one passage of a source collection's file that occurs exactly once, at the `version` readSource returned. Prefer it to writeSource for a change to a part of the file.",
      inputSchema: z.object({
        collection,
        version,
        edit: textEdit.describe(
          "One edit to the file, replacing a passage that occurs exactly once.",
        ),
      }),
      execute: ({ collection: name, version, edit }) =>
        writeAt(name, version, (current) => applyEdit(current, edit)),
    }),
  };
}

/** Whether an entry of the collection can have a markdown body, which no data format has. */
const hasBody = (col: CollectionManifestEntry): boolean =>
  entryFormats(col).some((format) => !isDataFormat(format));

/**
 * The catalog, bound to one runtime. Everything a tool needs beyond its own
 * arguments arrives in {@link ToolContext}, so the same definitions serve any binding.
 */
export function createCmsTools(context: ToolContext): CmsToolSet {
  const { call, config } = context;

  // A source collection has no entries the CMS reads, so its file has tools of its own.
  const entryCollections = Object.fromEntries(
    Object.entries(config.collections).filter(([, col]) => col.loaderType !== "source"),
  );
  const sourceNames = Object.keys(config.collections).filter(
    (name) => !Object.hasOwn(entryCollections, name),
  );
  const collection = collectionEnum(entryCollections).describe(
    "Name of a content or data collection.",
  );
  const libraries = mediaLibraries(config.media);
  const librarySchema = z.literal("repo").describe("Only draft media can be changed by an agent.");

  // Constrain writes to the files named by the loader.
  const entryIdOf = (col: CollectionManifestEntry) => {
    const [first, ...rest] = fixedIds(col);

    return first
      ? z.enum([first, ...rest]).describe("Id of an entry named by the loader.")
      : entryId;
  };

  /** The entry as the agent last read it, refused when it changed since. */
  const readAt = async (collection: string, id: string, expected: string) => {
    const current = await call("getEntry", { collection, id });

    if (current.version !== expected) throw new RefusalError(STALE);

    return current;
  };

  /** A save at the version the agent read, which the server refuses where the entry changed since. */
  const saveAt = (collection: string, id: string, entry: SaveEntryRequest) =>
    call("saveEntry", { collection, id, entry }).catch(refuseAs("staleVersion", STALE));

  /** One full-overwrite tool per collection with its exact data schema and format set, a markdown `body` where a format has one. */
  function writeEntryTool(name: string, col: CollectionManifestEntry) {
    const content = hasBody(col);
    const fields = content ? "frontmatter" : "fields";
    const common = {
      title: `Write ${name} entry`,
      entry: { kind: "write", collection: name } satisfies EntryTool,
      description: `Create or fully overwrite an entry in the "${name}" ${col.type} collection. \`data\` is the entry's ${fields}, described by this tool's schema${content ? ", and `body` its markdown content" : ""}. Overwriting needs the entry's \`version\` and keeps its \`format\`. Omit \`version\` only to create a new entry. Use ${entryToolName("edit", name)} to change only part of an existing entry.`,
    };
    const data = collectionDataSchema(col).describe(`Complete ${fields} of the "${name}" entry.`);
    const format = z
      .enum(entryFormats(col))
      .describe("File extension. The path must match the collection's loader patterns.");

    // Without a version the entry has to be new. With one, the write lands only on the read it names.
    const write = (
      id: string,
      entry: Omit<SaveEntryRequest, "expectedVersion">,
      expected: string | undefined,
    ) =>
      saveAt(name, id, { ...entry, expectedVersion: expected ?? null }).catch(
        refuseAs(
          "occupied",
          `An entry "${id}" already exists. Read it with getEntry and pass its version to overwrite it.`,
        ),
      );

    if (!content) {
      return defineTool({
        ...common,
        inputSchema: z.object({ id: entryIdOf(col), version: version.optional(), data, format }),
        execute: ({ id, version, data, format }) => write(id, { data, body: "", format }, version),
      });
    }

    return defineTool({
      ...common,
      inputSchema: z.object({
        id: entryIdOf(col),
        version: version.optional(),
        data,
        body: z.string().describe("Complete markdown body, replacing whatever is there."),
        format,
      }),
      execute: ({ id, version, data, body, format }) => write(id, { data, body, format }, version),
    });
  }

  /** One partial-update tool per collection: `data` is a patch (null removes a field) and a body edit is optional. */
  function editEntryTool(name: string, col: CollectionManifestEntry) {
    const content = hasBody(col);
    const fields = content ? "frontmatter fields" : "fields";
    const common = {
      title: `Edit ${name} entry`,
      entry: { kind: "edit", collection: name } satisfies EntryTool,
      description: `Partially update an existing entry in the "${name}" ${col.type} collection, at the \`version\` it was read at. \`data\` changes only the ${fields} you provide, set a field to null to remove it.${content ? " `body` replaces one passage of the markdown that occurs exactly once, and both are optional." : ""}`,
    };
    const data = collectionPatchSchema(col).describe(
      `${content ? "Frontmatter fields" : "Fields"} to change. Omitted fields keep their value, null removes one.`,
    );

    const edit = async (
      id: string,
      expected: string,
      patch?: Record<string, unknown>,
      body?: TextEdit,
    ) => {
      const current = await readAt(name, id, expected);

      return saveAt(name, id, {
        data: patch ? applyDataPatch(current.data, patch) : current.data,
        body: applyEdit(current.body, body),
        format: current.format,
        expectedVersion: expected,
      });
    };

    if (!content) {
      return defineTool({
        ...common,
        inputSchema: z.object({ id: entryIdOf(col), version, data }),
        execute: ({ id, version, data }) => edit(id, version, data),
      });
    }

    return defineTool({
      ...common,
      inputSchema: z.object({ id: entryIdOf(col), version, data: data.optional(), body: bodyEdit }),
      execute: ({ id, version, data, body }) => edit(id, version, data, body),
    });
  }

  // A collection the integration warned about is left out, since a gateway rejects a request over
  // one bad tool name. Reading it still works through the tools that take a name.
  const entryTools: CmsToolSet = Object.fromEntries(
    Object.entries(entryCollections)
      .filter(([name, col]) => unexposable(name, col) === null)
      .flatMap(([name, col]) => [
        [entryToolName("write", name), writeEntryTool(name, col)],
        [entryToolName("edit", name), editEntryTool(name, col)],
      ]),
  );

  // Offered only where there is a component to describe, since an empty enum
  // would leave a tool no call could satisfy.
  const componentNames = [...new Set(componentEntries(config.components).map(([name]) => name))];
  const componentTools: CmsToolSet = nonEmpty(componentNames)
    ? {
        getComponents: defineTool({
          title: "Describe MDX components",
          description:
            'Describe MDX components by name: the JSON Schema of their `props` and the prop that names an instance. getContentModel lists every component with what it is for, its kind and its children. In an MDX body a component is a JSX tag with literal props: a string in quotes (`title="Hi"`) and any other value as JSON in braces (`count={3}`, `items={[{ "label": "A" }]}`), never a variable, spread or other expression. A `block` component stands on lines of its own, an `inline` one within a line of text. Between its tags goes markdown with top-level components when its children are "markdown", only its listed child components when they are a set, and nothing when it has none, so the tag closes itself (`<Name />`). A component listing `collections` renders their entries, so what it shows is changed by editing those entries, not the component. Besides components, a body may only use `<div>` and `<span>` with a literal `class`. A body never imports anything, every component is available by name.',
          inputSchema: z.object({
            names: z
              .array(z.enum(componentNames))
              .min(1)
              .describe("Components to describe, as getContentModel lists them."),
          }),
          annotations: { readOnly: true },
          execute: async ({ names }) => componentDetails(config.components, names),
        }),
      }
    : {};

  // Offered only where there is a source collection, for the same reason as the components.
  const sourceTools: CmsToolSet = sourceNames.length ? createSourceTools(call, sourceNames) : {};

  return guarded({
    getContentModel: defineTool({
      title: "Describe the content model",
      description:
        "Describe this site's collections, candidate formats and loader patterns, media references, content languages and MDX components. Call this first when you do not already know the site.",
      inputSchema: z.object({}),
      annotations: { readOnly: true },
      execute: async () => contentModel(config),
    }),

    ...componentTools,

    ...sourceTools,

    listEntries: defineTool({
      title: "List entries",
      description:
        "List the entries of a collection, a page at a time, in the collection's order, or by id where a field of each file decides it. Ids are what every other entry tool takes. Where one file holds the whole collection, its `version` is that of every entry and moves with each write to any of them.",
      inputSchema: z.object({ collection, ...page }),
      annotations: { readOnly: true, untrustedOutput: true },
      execute: async ({ collection: name, ...range }) => {
        const listing = await call("listEntries", { collection: name });
        const { items: entries, ...rest } = paginate(listing.entries, range);
        const col = config.collections[name];

        // Entries that share a file share its version, which a reorder is based on.
        const version = listing.layout && listing.entries[0]?.blob;

        return {
          ...rest,
          ...(version && { version }),
          items: await titledEntries(call, col, { ...listing, entries }),
        };
      },
    }),

    getEntry: defineTool({
      title: "Read an entry",
      description:
        "Read an entry's full content: its `data` fields, its markdown `body`, the `format` it is stored in and the `version` a write to it has to carry.",
      inputSchema: z.object({ collection, id: entryId }),
      annotations: { readOnly: true, untrustedOutput: true },
      execute: ({ collection: name, id }) => call("getEntry", { collection: name, id }),
    }),

    reorderEntries: defineTool({
      title: "Reorder a collection",
      description:
        "Reorder a collection the content model marks reorderable by giving the complete ordered list of entry ids. Every existing id must appear exactly once.",
      inputSchema: z.object({
        collection,
        ids: z
          .array(entryId)
          .describe("Every id in the collection, in the order they should take."),
        version: z
          .string()
          .describe(
            "The `version` listEntries returned. Refused when the collection changed since.",
          ),
      }),
      execute: ({ collection: name, ids, version: expectedVersion }) =>
        call("reorderEntries", { collection: name, ids, expectedVersion }).catch(
          refuseAs("staleVersion", ORDER_STALE),
        ),
    }),

    renameEntry: defineTool({
      title: "Rename an entry",
      description:
        "Rename an entry (change its id) while keeping its content. Every reference to it in other entries is updated in the same change. Fails if an entry with the new id already exists, or the source is required.",
      inputSchema: z.object({
        collection,
        id: entryId,
        newId: z.string().describe("Id to move the entry to, which must be free."),
      }),
      // By id alone, since reading an entry only to move or delete it would cost its whole text.
      execute: ({ collection: name, id, newId }) =>
        renameEntry(context, { collection: name, id, newId, expectedVersion: null }),
    }),

    duplicateEntry: defineTool({
      title: "Duplicate an entry",
      description:
        "Duplicate an entry under a new id, copying its data and body. The target must be an allowed, unused id. A required file cannot be created by duplicating another entry.",
      inputSchema: z.object({
        collection,
        id: entryId.describe("Id of the entry to copy."),
        newId: z.string().describe("Id for the copy, which must be free."),
      }),
      execute: ({ collection: name, id, newId }) =>
        call("duplicateEntry", { collection: name, id, newId }),
    }),

    deleteEntry: defineTool({
      title: "Delete an entry",
      description:
        "Delete an entry. The deletion joins the pending changeset, so a human still reviews it before it is published. Refused while another entry still references it, which names those entries so they can be updated first. Required entries cannot be deleted.",
      inputSchema: z.object({ collection, id: entryId }),
      annotations: { destructive: true },
      execute: async ({ collection: name, id }) => {
        const revisions = await assertUnreferenced(context, { collection: name, id });

        return call("deleteEntry", { collection: name, id, expectedVersion: null, revisions });
      },
    }),

    listMedia: defineTool({
      title: "List media files",
      description:
        "List the media files (images and documents) of every media library, a page at a time. `library` and `path` address a file for renameMedia and deleteMedia, `ref` is the value to write into an image or file field, verbatim. A library that could not be listed is named in `errors`.",
      inputSchema: z.object(page),
      annotations: { readOnly: true, untrustedOutput: true },
      // The library addresses a file by its own path, while content stores a
      // reference built from it, so both are reported rather than left to be guessed.
      execute: async (range) => {
        const listings = await Promise.all(
          libraries.map((library) =>
            call("listMedia", { library }).then(
              (files) => ({ library, files, error: null }),
              (error: unknown) => ({ library, files: [], error: errorMessage(error) }),
            ),
          ),
        );
        const files = listings.flatMap(({ library, files }) =>
          files.map((file) => ({
            library,
            ...file,
            ref: mediaRef({ library, path: file.path }, config.media),
          })),
        );
        const errors = listings.flatMap(({ library, error }) =>
          error ? [{ library, error }] : [],
        );

        return { ...paginate(files, range), ...(errors.length > 0 && { errors }) };
      },
    }),

    renameMedia: defineTool({
      title: "Rename a media file",
      description:
        "Rename or move a media file within its library. References in fields, components and images follow the move. Cloud files are read only.",
      inputSchema: z.object({
        library: librarySchema,
        oldPath: z.string().describe("Current path of the file, as listMedia reports it."),
        newPath: z.string().describe("Path to move it to, in the same form."),
      }),
      annotations: { destructive: true },
      execute: ({ library, oldPath, newPath }) =>
        renameMedia(context, { library, from: oldPath, to: newPath }),
    }),

    deleteMedia: defineTool({
      title: "Delete a media file",
      description:
        "Delete a draft media file. Update any references first. Cloud files are read only.",
      inputSchema: z.object({
        library: librarySchema,
        path: z.string().describe("Path of the file, as listMedia reports it."),
      }),
      annotations: { destructive: true },
      execute: async (input) => {
        const revisions = await assertUnreferenced(context, input);

        return call("deleteMedia", { ...input, revisions });
      },
    }),

    getChanges: defineTool({
      title: "List pending changes",
      description:
        "List the changes pending in the current changeset: every file changed since the last publish, with how it changed. Only a human can publish or discard them.",
      inputSchema: z.object({}),
      annotations: { readOnly: true, untrustedOutput: true },
      execute: async () =>
        (await call("getChanges", {})).changes.map(({ path, kind, previousPath }) => ({
          path,
          kind,
          previousPath,
        })),
    }),

    ...entryTools,
  });
}
