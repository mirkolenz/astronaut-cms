import { describe, expect, it } from "vitest";
import { assertEntryWritable, type ContentSource } from "@/server/validation";
import {
  collectionEnum,
  collectionPatchSchema,
  validateAgainstSchema,
} from "@/shared/collection-schema";
import { ContentValidationError } from "@/shared/diagnostics";
import type { CollectionManifestEntry } from "@/shared/types";
import { repoMedia, s3Media } from "@tests/fixtures/media";

// An entry that does not match its collection schema is fatal to the site: Astro
// throws while syncing content and the dev server exits. These pin the two ways
// an agent edit used to be able to produce one.
const posts: CollectionManifestEntry = {
  name: "posts",
  type: "content",
  loaderType: "glob",
  loaderPattern: "**/*.md",
  loaderBase: "src/content/blog",
  loaderFileName: null,
  sort: { by: "id" },
  i18n: null,
  singleton: null,
  schema: {
    type: "object",
    shape: {
      title: { type: "string" },
      publishDate: { type: "date" },
      cover: { type: "image", optional: true },
      draft: { type: "boolean", optional: true },
    },
  },
};

it("rejects collection names when the site has no collections", () => {
  expect(collectionEnum({}).safeParse("posts").success).toBe(false);
});

// An agent's typo would otherwise be dropped from its write without a word.
it("refuses a key an agent's patch does not know", () => {
  expect(collectionPatchSchema(posts).safeParse({ titel: "Hello" }).success).toBe(false);
  expect(collectionPatchSchema(posts).safeParse({ title: "Hello" }).success).toBe(true);
});

describe("validateAgainstSchema", () => {
  it("accepts an entry that matches the collection schema", () => {
    expect(validateAgainstSchema(posts, { title: "Hello", publishDate: "2026-01-01" })).toEqual([]);
  });

  it("rejects an edit that dropped a required field", () => {
    const diagnostics = validateAgainstSchema(posts, { publishDate: "2026-01-01" });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ path: ["title"] });
  });

  it("rejects a date the site cannot parse", () => {
    const diagnostics = validateAgainstSchema(posts, { title: "Hello", publishDate: "next week" });

    expect(diagnostics[0]).toMatchObject({ path: ["publishDate"] });
  });

  it("accepts a real date read back as a Date (TOML) and an ISO timestamp", () => {
    expect(
      validateAgainstSchema(posts, { title: "Hello", publishDate: new Date("2026-01-01") }),
    ).toEqual([]);
    expect(
      validateAgainstSchema(posts, { title: "Hello", publishDate: "2026-01-01T10:00:00Z" }),
    ).toEqual([]);
  });
});

// Storage refuses the write itself, so no caller can skip the check.
const source: ContentSource = {
  listEntries: () => Promise.resolve([{ id: "a" }]),
  existingMedia: async (_library, paths) => new Set(paths.filter((path) => path === "hero.svg")),
  media: repoMedia(),
  components: {},
};

const complete = { title: "T", publishDate: "2026-01-01", cover: "/src/assets/hero.svg" };

const write = (data: Record<string, unknown>) => ({
  col: posts,
  id: "x",
  path: "src/content/blog/x.md",
  data,
  body: "",
  format: "md" as const,
});

describe("assertEntryWritable", () => {
  // The build resolves a relative asset value against the entry it is written in
  // (and so does the render-time resolver), so refusing to save one would make an
  // entry the site builds fine uneditable in the CMS.
  it("accepts an asset path written relative to the entry", async () => {
    await expect(
      assertEntryWritable(source, write({ ...complete, cover: "../../assets/hero.svg" })),
    ).resolves.toBeUndefined();
  });

  it("refuses an entry missing a required field", async () => {
    await expect(
      assertEntryWritable(source, write({ publishDate: "2026-01-01" })),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });

  it("refuses an invented asset path", async () => {
    await expect(
      assertEntryWritable(source, write({ ...complete, cover: "/src/assets/nope.png" })),
    ).rejects.toThrow(/not in the media library/);
  });

  it("allows a complete entry", async () => {
    await expect(assertEntryWritable(source, write(complete))).resolves.toBeUndefined();
  });

  it("refuses an id without a language in a localized collection", async () => {
    const col = { ...posts, i18n: { locales: ["en", "de"], defaultLocale: "en" } };
    const localized = { ...write(complete), col, id: "en/x", path: "src/content/blog/en/x.md" };

    await expect(assertEntryWritable(source, localized)).resolves.toBeUndefined();
    await expect(assertEntryWritable(source, { ...write(complete), col })).rejects.toThrow(
      /has to start with one of its languages/,
    );
  });

  // Astro types a plain image() field as imported metadata, which an
  // object-store URL would contradict, so only libraryImage(image) takes one.
  it("takes an object-store image only where the field accepts either library", async () => {
    const both: ContentSource = { ...source, media: s3Media() };
    const cover = "https://cdn.example.com/hero.svg";
    const repoOnly = {
      ...posts,
      schema: {
        type: "object" as const,
        shape: { cover: { type: "image" as const, repoOnly: true as const } },
      },
    };

    await expect(assertEntryWritable(both, { ...write({ cover }), col: repoOnly })).rejects.toThrow(
      /only takes repository files/,
    );
    await expect(assertEntryWritable(both, write({ ...complete, cover }))).resolves.toBeUndefined();
  });
});

// The storage layer reads the content model itself. When it did not, because
// the backend was constructed with an empty manifest, every write failed with
// "Unknown collection" instead of being validated.
describe("storage knows the content model", () => {
  it("validates a write rather than rejecting the collection", async () => {
    const { createStorage } = await import("@/server/storage");
    const storage = createStorage({ token: "", login: "test" });

    await expect(
      storage.saveEntry("posts", "hello", { data: {}, body: "", format: "md" }),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });
});
