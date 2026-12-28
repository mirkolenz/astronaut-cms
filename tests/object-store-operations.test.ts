import { expect, it, vi } from "vitest";
import { dispatch } from "@/server/operations";
import { referrersOf, trashUnused } from "@/shared/reference-scan";
import {
  backend,
  calling,
  context,
  scanContext,
  type Media,
  type Storage,
} from "@tests/fixtures/context";
import { draftSource, PUBLISHED } from "@/shared/references";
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
const [OWN, LIVE, DRAFTED] = ["1", "2", "3"].map((digit) => digit.repeat(40)) as [
  string,
  string,
  string,
];
const SAME = "src/content/blog/same.md";
/** Every file a scan read. */
const reads: string[] = [];

/** Content at `revision` with an entry showing `path` from the bucket, beside one that every revision holds alike. */
function showing(path: string, writes: unknown[][] = [], revision = OWN): Storage {
  const entry = {
    id: "first",
    path: "src/content/blog/first.md",
    format: "md" as const,
    data: {},
    body: `![cover](https://cdn.example.com/${path})`,
  };

  return backend<Storage>({
    revision: async () => revision,
    liveRevisions: async () => ({ [PUBLISHED]: LIVE, [draftSource("ada")]: DRAFTED }),
    listEntries: async (collection: string) =>
      collection === "references"
        ? []
        : [
            { collection, id: entry.id, format: entry.format, path: entry.path, blob: path },
            { collection, id: "same", format: entry.format, path: SAME, blob: "same" },
          ],
    readEntries: async (metas: readonly unknown[]) => metas.map(() => entry),
    getEntry: async () => entry,
    updateReferences: async (...args: unknown[]) => void writes.push(args),
    readTexts: async (paths: readonly string[]) => {
      reads.push(...paths);

      return paths.map((file) => {
        if (file === SAME) return "Text";

        return file.endsWith(".bib") ? "url = {https://cdn.example.com/cited.png}" : entry.body;
      });
    },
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
  const ctx = context({
    storage: showing(COVER, writes),
    media: () => media,
  });
  const scan = await referrersOf(scanContext(calling(ctx)), { library: "s3", path: COVER });

  await expect(
    dispatch(ctx, "renameMedia", { library: "s3", from: COVER, to: "hero.png", ...scan }),
  ).resolves.toMatchObject({ path: "hero.3fa405a8301ace34.png" });
  expect(copies).toEqual([[COVER, "hero.3fa405a8301ace34.png"]]);
  expect(writes).toEqual([
    [
      [
        expect.objectContaining({
          body: "![cover](https://cdn.example.com/hero.3fa405a8301ace34.png)",
        }),
      ],
      `rename ${COVER} to hero.3fa405a8301ace34.png`,
    ],
  ]);
});

it("parses content whose escapes hide a name, rather than keeping every file", async () => {
  const trashed: string[] = [];
  const media = backend<Media>({
    headMedia: async (paths: readonly string[]) => new Map(paths.map((path) => [path, 0])),
    deleteMedia: async (path: string) => void trashed.push(path),
  });
  const at = (revision = OWN) => showing("my&#95;cover.png", [], revision);
  const ctx = context({ storage: at(), media: () => media, at });

  await trashUnused(scanContext(calling(ctx)), "s3", ["my_cover.png", "unused.png"]);

  expect(trashed).toEqual(["unused.png"]);
});

it("trashes only old files that neither content, a source file, the site nor a draft uses", async () => {
  const trashed: string[] = [];
  const names = new Map([
    [OWN, COVER],
    [LIVE, "live.png"],
    [DRAFTED, "drafted.png"],
  ]);
  const used = [COVER, "live.png", "drafted.png", "cited.png"];
  const files = ["unused.png", ...used, "fresh.png", "undated.png"];
  const media = backend<Media>({
    headMedia: async (paths: readonly string[]) =>
      new Map(
        paths.map((path) => [
          path,
          path === "undated.png" ? undefined : path === "fresh.png" ? Date.now() : 0,
        ]),
      ),
    deleteMedia: async (path: string) => void trashed.push(path),
  });
  const ctx = context({
    storage: showing(COVER),
    media: () => media,
    at: (revision = OWN) => showing(names.get(revision)!, [], revision),
  });

  reads.length = 0;
  await expect(trashUnused(scanContext(calling(ctx)), "s3", files)).resolves.toBe(1);
  expect(trashed).toEqual(["unused.png"]);
  // The other sources leave out what the own draft holds as well.
  expect(reads.filter((path) => path === SAME)).toHaveLength(1);
});
