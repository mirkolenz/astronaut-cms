import { describe, expect, it, vi } from "vitest";
import { z } from "astro/zod";
import { dispatch, operations, type CmsCall, type OperationInput } from "@/server/operations";
import { DETAIL_BATCH, FIELD_BATCH } from "@/shared/operations";
import { titledEntries } from "@/shared/entry-listing";
import { assertUnreferenced, referrersOf } from "@/shared/reference-scan";
import { globCollection } from "@tests/fixtures/collections";
import {
  backend,
  calling,
  context,
  scanContext,
  type Media,
  type Storage,
} from "@tests/fixtures/context";
import type { EntryMeta } from "@/shared/types";
import { HttpError } from "@/server/errors";
import { READ_ONLY_OPERATIONS, isWriteOperation } from "@/shared/operations";
import { ContentValidationError } from "@/shared/diagnostics";

// The operation registry is the security boundary: a compromised admin can call
// anything here and nothing else. These pin the two properties that make it
// true. Only registered names run, and every input is checked before a backend
// sees it.

describe("dispatch", () => {
  it("refuses a name that is not an operation", async () => {
    await expect(dispatch(context(), "deleteRepository", {})).rejects.toBeInstanceOf(HttpError);
  });

  // Looking the name up directly would make every inherited property callable.
  it("refuses a property of Object.prototype", async () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      await expect(dispatch(context(), name, {})).rejects.toBeInstanceOf(HttpError);
    }
  });

  it("checks the input before the backend is reached", async () => {
    await expect(dispatch(context(), "listEntries", {})).rejects.toBeInstanceOf(
      ContentValidationError,
    );
    await expect(dispatch(context(), "getEntry", { collection: "posts" })).rejects.toBeInstanceOf(
      ContentValidationError,
    );
    await expect(
      dispatch(context(), "saveEntry", { collection: "posts", id: "x", entry: { format: "exe" } }),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });

  // A backend used to resolve an unknown name to the conventional directory for
  // it, which reads whatever happens to sit there. The collection set is fixed at
  // build time, so the name is checked against it here instead.
  it("refuses a collection the site does not declare", async () => {
    await expect(dispatch(context(), "listEntries", { collection: "blog" })).rejects.toBeInstanceOf(
      ContentValidationError,
    );
  });

  // A Zod dump is unreadable to an editor and useless to a model; findings are
  // what both of them act on.
  it("reports a schema failure as findings", async () => {
    await expect(dispatch(context(), "listEntries", {})).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ path: ["collection"] })],
    });
  });

  it("keeps available titles without reading files", async () => {
    const listed: EntryMeta[] = [
      { id: "hello", collection: "posts", path: "posts/hello.md", format: "md", title: "Hello" },
      { id: "world", collection: "posts", path: "posts/world.md", format: "md" },
    ];
    const readEntries = vi.fn();
    const ctx = context({
      storage: backend<Storage>({
        listEntries: () => Promise.resolve(listed.map((entry) => ({ ...entry, blob: "private" }))),
        readEntries,
      }),
    });

    await expect(dispatch(ctx, "listEntries", { collection: "posts" })).resolves.toEqual(
      listed.map((entry) => ({ ...entry, blob: "private" })),
    );
    expect(readEntries).not.toHaveBeenCalled();
  });

  it("bounds what one call reads from the provider", async () => {
    const ids = (length: number) => Array.from({ length }, (_, index) => `${index}`);

    await expect(
      dispatch(context(), "getEntryFields", { collection: "posts", ids: ids(FIELD_BATCH + 1) }),
    ).rejects.toBeInstanceOf(ContentValidationError);
    await expect(
      dispatch(context(), "getMediaSizes", { library: "repo", paths: ids(DETAIL_BATCH + 1) }),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });

  it("titles and orders a large collection a batch at a time", async () => {
    const col = globCollection("**/*.md", "posts", {
      sort: { by: "field", field: "rank" },
      titleField: "title",
    });
    const entries: EntryMeta[] = Array.from({ length: 60 }, (_, index) => ({
      id: `${index}`,
      collection: "posts",
      path: `posts/${index}.md`,
      format: "md",
    }));
    const batches: number[] = [];
    const call = (async (_, input) => {
      const { ids } = input as OperationInput<"getEntryFields">;

      batches.push(ids.length);

      return ids.map((id) => ({ id, title: `T${id}`, key: -Number(id) }));
    }) as CmsCall;

    const titled = await titledEntries(call, col, entries);

    expect(batches).toEqual([25, 25, 10]);
    expect(titled[0]).toMatchObject({ id: "59", title: "T59" });
  });

  // `READ_ONLY_OPERATIONS` lives in shared/ because the browser cannot import the
  // registry. The compiler checks its names, this checks the partition. A read
  // misfiled as a write makes the dev server swallow reloads and the assistant
  // report changes it did not make.
  it("classifies every operation as read or write", () => {
    const names = Object.keys(operations);

    for (const name of READ_ONLY_OPERATIONS) {
      expect(names, `${name} is not an operation`).toContain(name);
    }

    // Every write is a real operation too, by construction: the partition is
    // total, so this pins that the set never drifts into naming nothing.
    expect(names.filter((name) => !isWriteOperation(name)).sort()).toEqual(
      [...READ_ONLY_OPERATIONS].sort(),
    );
  });

  // The registry names CMS capabilities, never repository mechanics: no ref, no
  // commit, no provider parameter and no URL. That is what bounds the damage a
  // fully compromised admin can do, so it is asserted rather than left to review.
  it("exposes CMS capabilities only", () => {
    const forbidden = new Set(["ref", "sha", "branch", "commit", "url", "repo", "bucket", "token"]);

    for (const [name, operation] of Object.entries(operations)) {
      const shape = z.toJSONSchema(operation.schema, { io: "input", unrepresentable: "any" });

      for (const key of Object.keys(shape.properties ?? {})) {
        expect(forbidden.has(key), `${name} must not accept "${key}"`).toBe(false);
      }
    }
  });
});

describe("media references", () => {
  function referencing(name: string) {
    const writes: unknown[][] = [];
    const entry = {
      id: "first",
      path: "src/content/blog/first.md",
      format: "md" as const,
      data: {},
      body: "![cover](../../assets/cover.png)",
    };
    const storage = backend<Storage>({
      revision: async () => "head",
      listEntries: async (collection: string) => [
        { collection, id: entry.id, format: entry.format, path: entry.path },
      ],
      readEntries: async (metas: readonly unknown[]) => metas.map(() => entry),
      readTexts: async (paths: readonly string[]) => paths.map(() => entry.body),
      getEntry: async () => entry,
      updateReferences: async (...args: unknown[]) => void writes.push(args),
    });
    const media = backend<Media>({
      existingMedia: async () => new Set(["cover.png"]),
      deleteMedia: async () => void writes.push(["delete"]),
    });
    const ctx = context({
      session: { id: 1, token: "", login: name, signedInAt: 0 },
      storage,
      media: () => media,
    });

    return { ctx, writes, call: calling(ctx) };
  }

  const cover = { library: "repo" as const, path: "cover.png" };

  it("refuses to delete a file content references", async () => {
    const { call } = referencing("delete-test");

    await expect(assertUnreferenced(scanContext(call), cover)).rejects.toBeInstanceOf(
      ContentValidationError,
    );
  });

  it.each([
    ["is not blocked by an entry that does not parse", "---\ntitle: [\n---\n", "fulfilled"],
    [
      "is blocked by the prose of an entry that does not parse",
      "---\ntitle: [\n---\n\n![cover](../../assets/cover.png)\n",
      "rejected",
    ],
  ])("%s", async (_, text, status) => {
    const storage = backend<Storage>({
      revision: async () => "head",
      listEntries: async (collection: string) => [
        { collection, id: "broken", format: "md", path: "src/content/blog/broken.md" },
      ],
      readTexts: async (paths: readonly string[]) => paths.map(() => text),
    });
    const ctx = context({
      session: { id: 1, token: "", login: "broken-test", signedInAt: 0 },
      storage,
    });

    const [result] = await Promise.allSettled([
      assertUnreferenced(scanContext(calling(ctx)), cover),
    ]);

    expect(result.status).toBe(status);
  });

  it("moves a file in one commit with the references it rewrites", async () => {
    const { writes, call } = referencing("rename-test");
    const scan = await referrersOf(scanContext(call), cover);

    await call("renameMedia", { library: "repo", from: "cover.png", to: "moved.png", ...scan });

    expect(writes).toEqual([
      [
        [expect.objectContaining({ id: "first", body: "![cover](../../assets/moved.png)" })],
        "Rename cover.png to moved.png",
        { from: "cover.png", to: "moved.png" },
      ],
    ]);
  });
});
