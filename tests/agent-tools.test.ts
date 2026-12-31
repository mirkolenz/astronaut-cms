import { describe, expect, it, vi } from "vitest";
import { z } from "astro/zod";
import { INVALIDATIONS } from "@/client/lib/query-keys";
import {
  operations,
  type CmsCall,
  type OperationInput,
  type OperationName,
  type OperationOutput,
} from "@/server/operations";
import { ContentValidationError, diagnostic } from "@/shared/diagnostics";
import { READ_ONLY_OPERATIONS, isWriteOperation } from "@/shared/operations";
import { client } from "virtual:astronaut-cms/server";
import { components } from "@tests/fixtures/user-config";
import { createCmsTools } from "@/shared/tools/catalog";
import { reviewTool } from "@/shared/tools/review";
import { TOOL_NAME_PATTERN, unexposable } from "@/shared/tools/exposable";
import type { CmsToolSet, ToolConfig } from "@/shared/tools/types";
import { authorsCollection } from "@tests/fixtures/collections";
import { backend, calling, context, type Storage } from "@tests/fixtures/context";
import { s3Media } from "@tests/fixtures/media";

const config: ToolConfig = {
  media: client.media,
  contentI18n: null,
  collections: {
    ...client.collections,
    publications: {
      name: "publications",
      type: "content",
      loaderType: "source",
      loaderPattern: null,
      loaderBase: null,
      loaderFileName: "src/assets/publications.bib",
      sort: { by: "id" },
      i18n: null,
      fixedEntries: null,
      schema: null,
    },
  },
  // A block rendering a collection's entries, whose content is edited there.
  components: { ...components, Gallery: { ...components.Gallery!, collections: ["posts"] } },
};

const unreachable: CmsCall = () => Promise.reject(new Error("the server should not be reached"));

const catalog = (call: CmsCall = unreachable): CmsToolSet => createCmsTools({ call, config });

describe("the tool catalog", () => {
  it("keeps live media read only for agents", () => {
    const tools = createCmsTools({ call: unreachable, config: { ...config, media: s3Media() } });

    for (const name of ["deleteMedia", "renameMedia"]) {
      const input = { path: "a.png", oldPath: "a.png", newPath: "b.png" };
      const schema = tools[name]!.inputSchema;

      expect(schema.safeParse({ ...input, library: "repo" }).success).toBe(true);
      expect(schema.safeParse({ ...input, library: "s3" }).success).toBe(false);
    }
  });

  // The WebMCP binding registers whatever is in the catalog. A collection whose
  // schema cannot be lowered to JSON Schema, or whose name the API refuses,
  // would otherwise only surface as a console warning in somebody's browser.
  it("is registrable, tool by tool", () => {
    for (const [name, tool] of Object.entries(catalog())) {
      expect(name).toMatch(TOOL_NAME_PATTERN);
      expect(tool.description.length, name).toBeGreaterThan(0);
      expect(() =>
        z.toJSONSchema(tool.inputSchema, { target: "draft-2020-12", io: "input" }),
      ).not.toThrow();
    }
  });

  // The hint is what an outside agent uses to decide a call is safe to try, so
  // it has to agree with the one statement of which operations only read.
  it("hints read-only exactly where the registry says so", () => {
    for (const [name, tool] of Object.entries(catalog())) {
      if (!Object.hasOwn(operations, name)) continue;

      expect(tool.annotations?.readOnly === true, name).toBe(READ_ONLY_OPERATIONS.has(name));
    }
  });

  // The whole point of a tool per collection: the agent is handed the real
  // content model rather than a free-form record it has to guess at.
  it("carries each collection's own fields into its write tool", () => {
    const schema = z.toJSONSchema(catalog().writeEntry_posts!.inputSchema, { io: "input" });

    expect(schema).toMatchObject({
      properties: { data: { properties: { title: { type: "string" } } } },
    });
  });

  // A data file has no body, whatever type the collection was declared with.
  it("offers a body only where a format has one", () => {
    const team = { ...authorsCollection, name: "team", type: "content" } as const;
    const tools = createCmsTools({
      call: unreachable,
      config: { ...config, collections: { team } },
    });
    const properties = (name: string) =>
      Object.keys(z.toJSONSchema(tools[name]!.inputSchema, { io: "input" }).properties ?? {});

    expect(properties("writeEntry_team")).not.toContain("body");
    expect(properties("editEntry_team")).not.toContain("body");
    expect(properties("writeEntry_team")).toContain("data");
  });

  // Without them an agent can only imitate existing bodies: the content model
  // says where each component may go, and its props are handed out on demand.
  it("describes the MDX components a body may use", async () => {
    const tools = catalog();

    await expect(tools.getContentModel!.execute({})).resolves.toMatchObject({
      components: {
        Gallery: { kind: "block", collections: ["posts"], children: { Tile: { label: "Tile" } } },
      },
    });
    await expect(tools.getComponents!.execute({ names: ["Tile"] })).resolves.toEqual({
      Tile: {
        props: expect.objectContaining({ required: ["src", "alt"] }),
      },
    });
  });

  // A refusal the content caused says what to fix, so the agent corrects and
  // retries; only a real failure should end the call. Guarding the catalog as a
  // whole is what covers the read an edit derives its patch from.
  it("answers a refused call rather than failing", async () => {
    const refusing: CmsCall = () =>
      Promise.reject(new ContentValidationError([diagnostic("Title is required.")]));
    const tools = catalog(refusing);

    for (const tool of [tools.deleteEntry!, tools.editEntry_posts!]) {
      await expect(tool.execute({ collection: "posts", id: "hello" })).resolves.toHaveProperty(
        "error",
        expect.stringContaining("Title is required."),
      );
    }
  });
});

// Only the site's parser knows the entries of a source collection, so an agent
// edits its file, and only at the version it read.
describe("source writes", () => {
  it("edits the file instead of entries, refusing a stale version", async () => {
    const written: string[] = [];
    const { call, calls } = fakeServer({
      getSource: async () => ({
        path: "src/assets/publications.bib",
        content: "@a{x}",
        version: "v1",
      }),
      saveSource: async ({ content }) => {
        written.push(content);

        return { ok: true, version: "v2" };
      },
    });
    const tools = catalog(call);
    const edit = { collection: "publications", edit: { find: "x", replace: "y" } };

    expect(tools).not.toHaveProperty("writeEntry_publications");
    await expect(tools.editSource!.execute({ ...edit, version: "v0" })).resolves.toHaveProperty(
      "error",
    );
    await tools.editSource!.execute({ ...edit, version: "v1" });

    expect(calls).toEqual(["getSource", "getSource", "saveSource"]);
    expect(written).toEqual(["@a{y}"]);
  });
});

type Answers = {
  [K in OperationName]?: (input: OperationInput<K>) => Promise<OperationOutput<K>>;
};

/** A server answering what `answers` names, recording every call it receives. */
function fakeServer(answers: Answers) {
  const calls: OperationName[] = [];
  const saved: OperationInput<"saveEntry">[] = [];
  const call: CmsCall = (op, input) => {
    calls.push(op);

    const answer = answers[op];

    return answer ? answer(input) : Promise.reject(new Error(`unexpected ${op}`));
  };

  return { call, calls, saved };
}

// A write lands only on what the agent read, since anything else would apply its
// edit to text it never saw.
describe("entry writes", () => {
  const stored = {
    id: "hello",
    collection: "posts",
    path: "src/content/blog/hello.mdx",
    data: { title: "Hi" },
    body: "one two two",
    format: "mdx" as const,
    version: "v1",
  };

  const reading = () => {
    const server = fakeServer({
      getEntry: async () => stored,
      saveEntry: async (input) => {
        server.saved.push(input);

        return { ok: true, version: "v2" };
      },
    });

    return server;
  };

  it("refuses a stale version and a passage that does not occur exactly once", async () => {
    for (const input of [
      { version: "v0" },
      { version: "v1", body: { find: "two", replace: "2" } },
      { version: "v1", body: { find: "three", replace: "3" } },
    ]) {
      const { call, calls } = reading();

      await expect(
        catalog(call).editEntry_posts!.execute({ id: "hello", ...input }),
      ).resolves.toHaveProperty("error");
      expect(calls).toEqual(["getEntry"]);
    }
  });

  it("saves an edit at the version it read", async () => {
    const { call, saved } = reading();

    await catalog(call).editEntry_posts!.execute({
      id: "hello",
      version: "v1",
      body: { find: "one", replace: "1" },
    });
    expect(saved).toEqual([
      {
        collection: "posts",
        id: "hello",
        entry: { data: stored.data, body: "1 two two", format: "mdx", expectedVersion: "v1" },
      },
    ]);
  });

  it("says so when a new entry's id is taken", async () => {
    const { call } = fakeServer({
      saveEntry: () =>
        Promise.reject(
          Object.assign(new Error("An entry posts/hello already exists."), { code: "occupied" }),
        ),
    });

    await expect(
      catalog(call).writeEntry_posts!.execute({
        id: "hello",
        data: stored.data,
        body: "",
        format: "md",
      }),
    ).resolves.toHaveProperty("error", expect.stringContaining("already exists"));
  });

  // The server holds the write to the version, so the tool reads nothing first.
  it("answers a stale overwrite as one to read again", async () => {
    const { call, calls } = fakeServer({
      saveEntry: () =>
        Promise.reject(Object.assign(new Error("Changed."), { code: "staleVersion" })),
    });

    await expect(
      catalog(call).writeEntry_posts!.execute({
        id: "hello",
        version: "v1",
        data: stored.data,
        body: "",
        format: "md",
      }),
    ).resolves.toHaveProperty("error", expect.stringContaining("getEntry"));
    expect(calls).toEqual(["saveEntry"]);
  });
});

// Entries sharing a file share its version, so listing them is all a reorder has to read.
it("reorders a listed collection only at the version it was listed at", async () => {
  const listed = {
    collection: "authors",
    format: "json",
    path: "authors.json",
  } as const;
  const { call } = fakeServer({
    listEntries: async () => ({
      version: "v1",
      entries: ["a", "b"].map((id) => ({ ...listed, id })),
    }),
    reorderEntries: async ({ expectedVersion }) => {
      if (expectedVersion === "v1") return { ok: true };

      throw Object.assign(new Error("Changed."), { code: "staleVersion" });
    },
  });
  const { listEntries, reorderEntries } = catalog(call);
  const order = { collection: "authors", ids: ["b", "a"] };

  await expect(
    listEntries!.execute({ collection: "authors", offset: 0, limit: 1 }),
  ).resolves.toMatchObject({ version: "v1", nextOffset: 1 });
  await expect(reorderEntries!.execute({ ...order, version: "v1" })).resolves.toEqual({ ok: true });
  await expect(reorderEntries!.execute({ ...order, version: "v0" })).resolves.toHaveProperty(
    "error",
    expect.stringContaining("listEntries"),
  );
});

it("lists media a page at a time, naming a library that could not be listed", async () => {
  const { call } = fakeServer({
    listMedia: async ({ library }) => {
      if (library === "s3") throw new Error("store down");

      return [
        { path: "a.png", size: 1 },
        { path: "b.png", size: 1 },
      ];
    },
  });
  const tools = createCmsTools({ call, config: { ...config, media: s3Media() } });

  await expect(tools.listMedia!.execute({ offset: 0, limit: 1 })).resolves.toEqual({
    items: [{ library: "repo", path: "a.png", size: 1, ref: expect.any(String) }],
    total: 2,
    nextOffset: 1,
    errors: [{ library: "s3", error: "store down" }],
  });
});

it("opens no review once the agent cancelled asking for it", async () => {
  const open = vi.fn();
  const getChanges = async () => ({
    changes: [{ path: "a.md", kind: "added" as const }],
    digest: "",
    behind: false,
  });
  const call = calling(context({ storage: backend<Storage>({ getChanges }) }));
  const tool = reviewTool(call, open);

  await expect(tool.execute({}, AbortSignal.abort())).rejects.toThrow("aborted");
  expect(open).not.toHaveBeenCalled();

  await expect(tool.execute({})).resolves.toHaveProperty("changes");
  expect(open).toHaveBeenCalledOnce();
});

// A gateway rejects the whole request over one bad tool name, so a single
// collection the CMS is perfectly happy with would otherwise take the assistant
// down. Caught at build, where the person who can rename it is looking.
it("refuses a collection no tool can be named after", () => {
  const col = client.collections.posts!;

  expect(unexposable("posts", col)).toBeNull();
  expect(unexposable("blog posts", col)).toMatch(/not a usable tool name/);
  expect(unexposable("news.de", col)).toMatch(/not a usable tool name/);
  // `writeEntry_` counts towards the 64 characters, which is the part a name
  // just under the limit would otherwise pass.
  expect(unexposable("a".repeat(60), col)).toMatch(/not a usable tool name/);
});

// Stated per operation rather than per call site, so the assistant and any agent
// reaching the same operations over WebMCP age the cache too. A write missing
// here leaves the open admin showing content it just replaced.
it("states what every write operation ages", () => {
  expect(Object.keys(INVALIDATIONS).sort()).toEqual(
    Object.keys(operations).filter(isWriteOperation).sort(),
  );
});
