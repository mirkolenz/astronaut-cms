/**
 * The tools, each a single call into the server's operation registry, bound by the same rules as the UI.
 * A refusal the content caused comes back as a result the agent can correct, a real failure as a failed call.
 * Nothing publishes, and the server refuses to remove or move anything still referenced,
 * which is what makes the catalog safe for an agent we did not write.
 */
import { z } from "astro/zod";
import {
  collectionDataSchema,
  collectionEnum,
  collectionFormatEnum,
  collectionPatchSchema,
} from "@/shared/collection-schema";
import { componentEntries } from "@/shared/component-lookup";
import { ContentValidationError } from "@/shared/diagnostics";
import { mediaLibraries, mediaRef } from "@/shared/media";
import { unexposable } from "@/shared/tools/exposable";
import { singletonIds, type CollectionManifestEntry, type SaveEntryRequest } from "@/shared/types";
import { errorCode, errorMessage, type ErrorCode } from "@/shared/errors";
import { componentDetails } from "@/shared/tools/components";
import { contentModel } from "@/shared/tools/content-model";
import {
  defineTool,
  entryToolName,
  type CmsToolSet,
  type EntryTool,
  type ToolContext,
} from "@/shared/tools/types";

const entryId = z.string().describe('Id of an entry, as listEntries reports it (e.g. "about").');

// One passage of the body, replaced. No line ranges, since lines shift with
// every edit and the agent would be counting in a body it last saw before them.
const bodyEdit = z
  .object({
    find: z
      .string()
      .min(1)
      .describe(
        "Exact text to replace, which must occur exactly once in the body. Include surrounding text to make it unique.",
      ),
    replace: z.string().describe("Text to put in its place."),
  })
  .describe("One edit to the markdown body, replacing a passage that occurs exactly once.")
  .optional();

const version = z
  .string()
  .describe(
    "The `version` getEntry or the last write of this entry returned. A write is refused when the entry changed since.",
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

type BodyEdit = NonNullable<z.infer<typeof bodyEdit>>;

/**
 * Merges a partial patch into existing data: provided fields are set, `null` (or
 * `undefined`) removes the field, and absent fields are left untouched.
 */
function applyDataPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...current };

  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) delete result[key];
    else result[key] = value;
  }

  return result;
}

/** Applies an optional body edit, or refuses with why it cannot, so the agent can retry. */
function applyBodyEdit(body: string, edit: BodyEdit | undefined): string {
  if (!edit) return body;

  const at = body.indexOf(edit.find);

  if (at === -1) {
    throw new RefusalError(
      "The text to replace was not found. Copy it exactly from the current body.",
    );
  }

  if (body.includes(edit.find, at + 1)) {
    throw new RefusalError(
      "The text to replace occurs more than once. Include more surrounding text so it matches exactly once.",
    );
  }

  return body.slice(0, at) + edit.replace + body.slice(at + edit.find.length);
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
            if (error instanceof ContentValidationError || error instanceof RefusalError) {
              return { error: error.message };
            }

            throw error;
          }
        },
      },
    ]),
  );
}

/**
 * The catalog, bound to one runtime. Everything a tool needs beyond its own
 * arguments arrives in {@link ToolContext}, which is what lets the same
 * definitions serve the browser and, in time, an MCP server.
 */
export function createCmsTools({ call, config }: ToolContext): CmsToolSet {
  const collection = collectionEnum(config.collections).describe(
    "Name of a content or data collection.",
  );
  const libraries = mediaLibraries(config.media);
  const librarySchema = z
    .enum(libraries)
    .describe("Media library holding the file, as listMedia reports it.");

  // The one id a singleton's tools take, so an agent cannot even ask for another.
  const entryIdOf = (col: CollectionManifestEntry) => {
    const [first, ...rest] = singletonIds(col);

    return first
      ? z
          .enum([first, ...rest])
          .describe("Id of the collection's entry, one per language when localized.")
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

  /**
   * One full-overwrite tool per collection, carrying that collection's exact
   * data schema and format set. The two kinds differ only in the markdown
   * `body`, so everything they say about themselves is built once above them.
   */
  function writeEntryTool(name: string, col: CollectionManifestEntry) {
    const content = col.type === "content";
    const fields = content ? "frontmatter" : "fields";
    const common = {
      title: `Write ${name} entry`,
      entry: { kind: "write", collection: name } satisfies EntryTool,
      description: `Create or fully overwrite an entry in the "${name}" ${col.type} collection. \`data\` is the entry's ${fields}, described by this tool's schema${content ? ", and `body` its markdown content" : ""}. Overwriting needs the entry's \`version\` and keeps its \`format\`. Omit \`version\` only to create a new entry. Use ${entryToolName("edit", name)} to change only part of an existing entry.`,
    };
    const data = collectionDataSchema(col).describe(`Complete ${fields} of the "${name}" entry.`);
    const format = collectionFormatEnum(col).describe(
      "File format to store the entry in, which decides its file extension.",
    );

    // Without a version the entry has to be new. With one, the write lands only on the read it names.
    const write = async (id: string, entry: SaveEntryRequest, expected: string | undefined) => {
      if (expected === undefined) {
        return call("saveEntry", {
          collection: name,
          id,
          entry: { ...entry, createOnly: true },
        }).catch(
          refuseAs(
            "occupied",
            `An entry "${id}" already exists. Read it with getEntry and pass its version to overwrite it.`,
          ),
        );
      }

      return saveAt(name, id, { ...entry, expectedVersion: expected });
    };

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

  /**
   * One partial-update tool per collection. `data` is a patch (every field
   * optional, null removes one), and a content collection also accepts an edit
   * to the markdown `body`, which is what makes its patch optional in turn.
   */
  function editEntryTool(name: string, col: CollectionManifestEntry) {
    const content = col.type === "content";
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
      body?: BodyEdit,
    ) => {
      const current = await readAt(name, id, expected);

      return saveAt(name, id, {
        data: patch ? applyDataPatch(current.data, patch) : current.data,
        body: applyBodyEdit(current.body, body),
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

  // A collection the integration already warned about is left out rather than
  // offered and then refused: a gateway rejects a request over one bad tool
  // name, so including it would cost the whole catalog rather than that one
  // collection. Reading it still works, through the tools that take a name.
  const entryTools: CmsToolSet = Object.fromEntries(
    Object.entries(config.collections)
      .filter(([name, col]) => unexposable(name, col) === null)
      .flatMap(([name, col]) => [
        [entryToolName("write", name), writeEntryTool(name, col)],
        [entryToolName("edit", name), editEntryTool(name, col)],
      ]),
  );

  // Offered only where there is a component to describe, since an empty enum
  // would leave a tool no call could satisfy.
  const componentNames = [...new Set(componentEntries(config.components).map(([name]) => name))];
  const componentTools: CmsToolSet = componentNames.length
    ? {
        getComponents: defineTool({
          title: "Describe MDX components",
          description:
            'Describe MDX components by name: the JSON Schema of their `props` and the prop that names an instance. getContentModel lists every component with what it is for, its kind and its children. In an MDX body a component is a JSX tag with literal props: a string in quotes (`title="Hi"`) and any other value as JSON in braces (`count={3}`, `items={[{ "label": "A" }]}`), never a variable, spread or other expression. A `block` component stands on lines of its own, an `inline` one within a line of text. Between its tags goes markdown with top-level components when its children are "markdown", only its listed child components when they are a set, and nothing when it has none, so the tag closes itself (`<Name />`). A component listing `collections` renders their entries, so what it shows is changed by editing those entries, not the component. Besides components, a body may only use `<div>` and `<span>` with a literal `class`. A body never imports anything, every component is available by name.',
          inputSchema: z.object({
            names: z
              .array(z.enum(componentNames as [string, ...string[]]))
              .min(1)
              .describe("Components to describe, as getContentModel lists them."),
          }),
          annotations: { readOnly: true },
          execute: async ({ names }) => componentDetails(config.components, names),
        }),
      }
    : {};

  return guarded({
    getContentModel: defineTool({
      title: "Describe the content model",
      description:
        "Describe this site's content model: which collections exist, whether each stores data or content, the file formats it accepts, how image and file fields spell a media reference, the site's content languages, and the MDX components an entry body may use. Call this first when you do not already know the site.",
      inputSchema: z.object({}),
      annotations: { readOnly: true },
      execute: async () => contentModel(config),
    }),

    ...componentTools,

    listEntries: defineTool({
      title: "List entries",
      description:
        "List the entries of a collection, a page at a time, in the collection's order. Ids are what every other entry tool takes.",
      inputSchema: z.object({ collection, ...page }),
      annotations: { readOnly: true, untrustedOutput: true },
      execute: async ({ collection: name, ...range }) =>
        paginate(await call("listEntries", { collection: name }), range),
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
      }),
      execute: ({ collection: name, ids }) => call("reorderEntries", { collection: name, ids }),
    }),

    renameEntry: defineTool({
      title: "Rename an entry",
      description:
        "Rename an entry (change its id) while keeping its content. Every reference to it in other entries is updated in the same change. Fails if an entry with the new id already exists, and in a singleton collection.",
      inputSchema: z.object({
        collection,
        id: entryId,
        newId: z.string().describe("Id to move the entry to, which must be free."),
      }),
      execute: ({ collection: name, id, newId }) =>
        call("renameEntry", { collection: name, id, newId }),
    }),

    duplicateEntry: defineTool({
      title: "Duplicate an entry",
      description:
        "Duplicate an entry under a new id, copying its data and body. Fails if an entry with the new id already exists, and in a singleton collection.",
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
        "Delete an entry. The deletion joins the pending changeset, so a human still reviews it before it is published. Refused while another entry still references it, which names those entries so they can be updated first. Fails in a singleton collection.",
      inputSchema: z.object({ collection, id: entryId }),
      annotations: { destructive: true },
      execute: ({ collection: name, id }) => call("deleteEntry", { collection: name, id }),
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
        "Rename or move a media file within its library. Every image or file field, component prop and markdown image referencing it is updated in the same change, a path mentioned only as plain text is not. An object-store file the published site still uses is refused.",
      inputSchema: z.object({
        library: librarySchema,
        oldPath: z.string().describe("Current path of the file, as listMedia reports it."),
        newPath: z.string().describe("Path to move it to, in the same form."),
      }),
      annotations: { destructive: true },
      execute: ({ library, oldPath, newPath }) =>
        call("renameMedia", { library, from: oldPath, to: newPath }),
    }),

    deleteMedia: defineTool({
      title: "Delete a media file",
      description:
        "Delete a media file. Refused while content still references it, in the published site too for an object store, which names those entries so they can be updated first. In an object store the file is moved to the library's trash rather than dropped.",
      inputSchema: z.object({
        library: librarySchema,
        path: z.string().describe("Path of the file, as listMedia reports it."),
      }),
      annotations: { destructive: true },
      execute: (input) => call("deleteMedia", input),
    }),

    getChanges: defineTool({
      title: "List pending changes",
      description:
        "List the changes pending in the current changeset: every file changed since the last publish, with how it changed. Only a human can publish or discard them.",
      inputSchema: z.object({}),
      annotations: { readOnly: true, untrustedOutput: true },
      // The diffs themselves are for the user to read in the review screen, the
      // agent only needs to know what is pending.
      execute: async () =>
        (await call("getChanges", {})).map(({ path, kind, previousPath }) => ({
          path,
          kind,
          previousPath,
        })),
    }),

    ...entryTools,
  });
}
