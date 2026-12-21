import { describe, expect, it, vi } from "vitest";
import { z } from "astro/zod";
import { dispatch, operations } from "@/server/operations";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/errors";
import { READ_ONLY_OPERATIONS, isWriteOperation } from "@/shared/operations";
import { ContentValidationError } from "@/shared/diagnostics";

// The operation registry is the security boundary: a compromised admin can call
// anything here and nothing else. These pin the two properties that make it
// true. Only registered names run, and every input is checked before a backend
// sees it.

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  const unreachable = () => {
    throw new Error("the backend should not have been reached");
  };

  return {
    session: { id: 1, token: "", login: "test", signedInAt: 0 },
    storage: new Proxy({}, { get: () => unreachable }) as RequestContext["storage"],
    media: () => new Proxy({}, { get: () => unreachable }) as never,
    published: unreachable,
    ...overrides,
  };
}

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

  it("keeps available titles without reading files or exposing blob ids", async () => {
    const listed = [
      { id: "hello", collection: "posts", path: "posts/hello.md", format: "md", title: "Hello" },
      { id: "world", collection: "posts", path: "posts/world.md", format: "md" },
    ];
    const readEntry = vi.fn();
    const ctx = context({
      storage: {
        listEntries: () => Promise.resolve(listed.map((entry) => ({ ...entry, blob: "private" }))),
        readEntry,
      } as unknown as RequestContext["storage"],
    });

    await expect(dispatch(ctx, "listEntries", { collection: "posts" })).resolves.toEqual(listed);
    expect(readEntry).not.toHaveBeenCalled();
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
    const storage = {
      listEntries: async (collection: string) => [
        { collection, id: entry.id, format: entry.format, path: entry.path },
      ],
      readEntry: async () => entry,
      getEntry: async () => entry,
      updateReferences: async (...args: unknown[]) => void writes.push(args),
    } as unknown as RequestContext["storage"];
    const media = {
      existingMedia: async () => new Set(["cover.png"]),
      deleteMedia: async () => void writes.push(["delete"]),
    } as unknown as ReturnType<RequestContext["media"]>;
    const ctx = context({
      session: { id: 1, token: "", login: name, signedInAt: 0 },
      storage,
      media: () => media,
    });

    return { ctx, writes };
  }

  it("refuses to delete a file content references", async () => {
    const { ctx, writes } = referencing("delete-test");

    await expect(
      dispatch(ctx, "deleteMedia", { library: "repo", path: "cover.png" }),
    ).rejects.toBeInstanceOf(ContentValidationError);
    expect(writes).toEqual([]);
  });

  it("moves a file in one commit with the references it rewrites", async () => {
    const { ctx, writes } = referencing("rename-test");

    await dispatch(ctx, "renameMedia", { library: "repo", from: "cover.png", to: "moved.png" });

    expect(writes).toEqual([
      [
        [expect.objectContaining({ id: "first", body: "![cover](../../assets/moved.png)" })],
        "Rename cover.png to moved.png",
        { from: "cover.png", to: "moved.png" },
      ],
    ]);
  });
});
