import { expect, it, vi } from "vitest";
import { dispatch } from "@/server/operations";
import { backend, context, type Media, type Storage } from "@tests/fixtures/context";
import type { EntryReader } from "@/server/storage/types";
import { ContentValidationError } from "@/shared/diagnostics";

// An object store's keys are written once: an upload is named by its content,
// a rename copies, and only cleanup removes a file, once nothing uses it.

vi.mock("virtual:astronaut-cms/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("virtual:astronaut-cms/server")>();
  const { s3Media } = await import("@tests/fixtures/media");

  const references = {
    name: "references",
    loaderType: "source",
    loaderFileName: "src/content/references.bib",
  };

  return {
    ...original,
    client: {
      ...original.client,
      collections: { ...original.client.collections, references },
      media: s3Media(),
    },
  };
});

const SHA256 = "0123456789abcdef".repeat(4);
const COVER = "cover.0123456789abcdef.png";

/** Content whose one entry shows `path` from the bucket. */
function showing(path: string, writes: unknown[][] = []): Storage {
  const entry = {
    id: "first",
    path: "src/content/blog/first.md",
    format: "md" as const,
    data: {},
    body: `![cover](https://cdn.example.com/${path})`,
  };

  return backend<Storage>({
    listEntries: async (collection: string) =>
      collection === "references"
        ? []
        : [{ collection, id: entry.id, format: entry.format, path: entry.path }],
    readEntries: async (metas: readonly unknown[]) => metas.map(() => entry),
    getEntry: async () => entry,
    updateReferences: async (...args: unknown[]) => void writes.push(args),
    readText: async () => "url = {https://cdn.example.com/cited.png}",
  });
}

it("names an upload by its content and never writes over a key", async () => {
  const begun: unknown[][] = [];
  const media = backend<Media>({
    beginUpload: async (...args: unknown[]) => {
      begun.push(args);

      return { direct: true, url: "https://s3.example.com/upload", headers: {} };
    },
  });
  const ctx = context({ media: () => media });
  const upload = { library: "s3", path: "photos/hero.7777777777777777.jpg", size: 3 };

  await expect(dispatch(ctx, "beginUpload", { ...upload, sha256: SHA256 })).resolves.toMatchObject({
    path: "photos/hero.0123456789abcdef.jpg",
  });
  expect(begun).toEqual([["photos/hero.0123456789abcdef.jpg", { size: 3, sha256: SHA256 }]]);
  await expect(dispatch(ctx, "beginUpload", upload)).rejects.toBeInstanceOf(ContentValidationError);
});

it("renames by copying under the file's own content hash and rewriting the draft", async () => {
  const writes: unknown[][] = [];
  const copies: unknown[][] = [];
  const media = backend<Media>({
    existingMedia: async () => new Set([COVER]),
    renameMedia: async (...args: unknown[]) => void copies.push(args),
    readMedia: async () => ({ body: new Blob(["cover"]).stream() }),
  });
  const ctx = context({ storage: showing(COVER, writes), media: () => media });

  await expect(
    dispatch(ctx, "renameMedia", { library: "s3", from: COVER, to: "hero.png" }),
  ).resolves.toMatchObject({ path: "hero.3fa405a8301ace34.png" });
  expect(copies).toEqual([[COVER, "hero.3fa405a8301ace34.png"]]);
  expect(writes).toEqual([
    [
      [
        expect.objectContaining({
          body: "![cover](https://cdn.example.com/hero.3fa405a8301ace34.png)",
        }),
      ],
      `Rename ${COVER} to hero.3fa405a8301ace34.png`,
    ],
  ]);
});

it("trashes only old files that neither content, a source file, the site nor a draft uses", async () => {
  const trashed: string[] = [];
  const used = [COVER, "live.png", "drafted.png", "cited.png"];
  const files = ["unused.png", ...used, "fresh.png", "undated.png"];
  const media = backend<Media>({
    listMedia: async () =>
      files.map((path) => ({
        path,
        size: 1,
        ...(path !== "undated.png" && { modified: path === "fresh.png" ? Date.now() : 0 }),
      })),
    deleteMedia: async (path: string) => void trashed.push(path),
  });
  const ctx = context({
    storage: showing(COVER),
    media: () => media,
    published: (): EntryReader => showing("live.png"),
    drafts: async () => [{ login: "ada", reader: showing("drafted.png") }],
  });

  await expect(dispatch(ctx, "trashUnusedMedia", { library: "s3" })).resolves.toEqual({
    trashed: ["unused.png"],
    remaining: 0,
  });
  expect(trashed).toEqual(["unused.png"]);
});
