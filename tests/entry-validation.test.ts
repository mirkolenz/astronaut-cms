import { z } from "astro/zod";
import { file } from "@/internal/loader-stubs";
import { describe, expect, it } from "vitest";
import { assertEntryWritable, assertSourceWritable, type ContentSource } from "@/server/validation";
import {
  collectionEnum,
  collectionPatchSchema,
  validateAgainstSchema,
} from "@/shared/collection-schema";
import { ContentValidationError } from "@/shared/diagnostics";
import { LINK_MESSAGE } from "@/shared/links";
import type { CollectionManifestEntry } from "@/shared/types";
import { blogCollection } from "@tests/fixtures/collections";
import { repoMedia, s3Media } from "@tests/fixtures/media";
import { project } from "@tests/fixtures/project";
import { devBranch } from "@tests/fixtures/dev-branch";

// An entry that does not match its collection schema is fatal to the site: Astro
// throws while syncing content and the dev server exits. These pin the two ways
// an agent edit used to be able to produce one.
const posts: CollectionManifestEntry = {
  ...blogCollection,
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

  it("accepts any spelling of a date astro reads, but no impossible day", () => {
    const check = (publishDate: string) =>
      validateAgainstSchema(posts, { title: "Hello", publishDate });

    for (const date of ["Jul 08 2022", "2024/01/05", "2024-1-5"]) expect(check(date)).toEqual([]);

    expect(check("2024-02-31")).toHaveLength(1);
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
  loadCollections: async () => ({ collections: { posts: {} } }),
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

it("runs the site's original cross-field rules on edits", async () => {
  const schema = z
    .object({ draft: z.boolean(), title: z.string() })
    .refine(({ draft, title }) => draft || title.length > 1, {
      message: "Give published posts a longer title.",
      path: ["title"],
    });
  const rules = {
    ...source,
    loadCollections: async () => ({ collections: { posts: { schema } } }),
  };

  await expect(
    assertEntryWritable(rules, write({ ...complete, draft: true })),
  ).resolves.toBeUndefined();
  await expect(assertEntryWritable(rules, write({ ...complete, draft: false }))).rejects.toThrow(
    "Give published posts a longer title.",
  );
});

it("reports the site's wording beside CMS-only checks", async () => {
  const schema = z.object({
    title: z.string().min(3, "A headline needs three letters."),
    publishDate: z.coerce.date(),
    cta: z.string(),
  });
  const rules = {
    ...source,
    loadCollections: async () => ({ collections: { posts: { schema } } }),
  };
  const col: CollectionManifestEntry = {
    ...posts,
    schema: {
      type: "object",
      shape: {
        title: { type: "string", minLength: 3 },
        publishDate: { type: "date" },
        cta: { type: "string", format: "link" },
      },
    },
  };
  const error: unknown = await assertEntryWritable(rules, {
    ...write({ title: "T", cta: "javascript:x" }),
    col,
  }).catch((refusal: unknown) => refusal);

  expect(error instanceof ContentValidationError && error.diagnostics).toEqual([
    { path: ["cta"], message: LINK_MESSAGE, schema: true },
    { path: ["title"], message: "A headline needs three letters." },
    { path: ["publishDate"], message: expect.stringContaining("expected date"), schema: true },
  ]);
});

it("takes the words of a sitewide customError, called once per site issue", async () => {
  const schema = z.object({ title: z.string().min(3), publishDate: z.string().min(99, "Own.") });
  const rules = {
    ...source,
    loadCollections: async () => ({ collections: { posts: { schema } } }),
  };
  const { customError } = z.config();
  const calls: PropertyKey[][] = [];

  z.config({
    customError: ({ code, path }) => {
      calls.push(path ?? []);

      return code === "too_small" ? "Too brief." : undefined;
    },
  });

  try {
    const error: unknown = await assertEntryWritable(rules, write(complete)).catch(
      (refusal: unknown) => refusal,
    );

    expect(error instanceof ContentValidationError && error.diagnostics).toEqual([
      { path: ["title"], message: "Too brief." },
      { path: ["publishDate"], message: "Own." },
    ]);
    expect(calls).toEqual([["title"]]);
  } finally {
    z.config({ customError });
  }
});

it("keeps authored messages that happen to match a default message elsewhere", async () => {
  const schema = z.object({ title: z.string(), publishDate: z.string() }).superRefine((_, ctx) => {
    ctx.addIssue({ code: "custom" });
    ctx.addIssue({ code: "custom", path: ["publishDate"], message: "Invalid input" });
  });
  const rules = {
    ...source,
    loadCollections: async () => ({ collections: { posts: { schema } } }),
  };
  const error: unknown = await assertEntryWritable(
    rules,
    write({ ...complete, publishDate: "bad" }),
  ).catch((refusal: unknown) => refusal);

  expect(error instanceof ContentValidationError && error.diagnostics).toEqual([
    { path: [], message: "Invalid input" },
    { path: ["publishDate"], message: "Invalid input" },
  ]);
});

it("keeps structural diagnostics even when site rules would throw", async () => {
  const cause = new Error("Broken site transform");
  let loads = 0;
  const posts = {
    schema: () => {
      loads++;

      return z.object({}).transform(() => {
        throw cause;
      });
    },
  };
  const rules = { ...source, loadCollections: async () => ({ collections: { posts } }) };

  await expect(assertEntryWritable(rules, write({}))).rejects.toBeInstanceOf(
    ContentValidationError,
  );

  for (const title of ["First", "Second"]) {
    await expect(assertEntryWritable(rules, write({ ...complete, title }))).rejects.toMatchObject({
      code: "internal",
      cause,
    });
  }

  expect(loads).toBe(1);
});

it("checks source files with the loader's parser and schema", async () => {
  const loader = {
    ...file("publications.bib", {
      parser(text: string) {
        if (!text) throw new Error("Missing citation");

        return { paper: { title: text } };
      },
    }),
    schema: z.object({ title: z.string().trim().min(1) }),
  };
  const rules = {
    ...source,
    loadCollections: async () => ({ collections: { publications: { loader } } }),
  };

  await expect(assertSourceWritable(rules, "publications", "")).rejects.toThrow("Missing citation");
  await expect(assertSourceWritable(rules, "publications", " ")).rejects.toThrow("paper");
  await expect(assertSourceWritable(rules, "publications", "A paper")).resolves.toBeUndefined();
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

  it("reports each missing image field alongside schema errors", async () => {
    const cover = "/src/assets/nope.png";
    const attempt = assertEntryWritable(source, {
      ...write({ cover, publishDate: complete.publishDate }),
      body: "![Photo](../../assets/nope.png)",
    });

    await expect(attempt).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ path: ["title"] }),
        expect.objectContaining({ path: ["cover"] }),
        expect.objectContaining({ path: ["markdown image"], body: true }),
      ]),
    });
  });

  it("refuses an invented asset path", async () => {
    await expect(
      assertEntryWritable(source, write({ ...complete, cover: "/src/assets/nope.png" })),
    ).rejects.toThrow(/not in the media library/);
  });

  it("refuses a layout only where astro would import it", async () => {
    const { path, ...entry } = write({ ...complete, layout: "data:text/javascript,alert(1)" });

    await expect(
      assertEntryWritable(source, {
        ...entry,
        path: path.replace(/\.\w+$/, ".mdx"),
        format: "mdx",
      }),
    ).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ path: ["layout"] })]),
    });
    await expect(assertEntryWritable(source, { ...entry, path })).resolves.toBeUndefined();
  });

  it("allows a complete entry", async () => {
    await expect(assertEntryWritable(source, write(complete))).resolves.toBeUndefined();
  });

  it("checks Markdown library images and rejects non-image files before saving", async () => {
    await expect(
      assertEntryWritable(source, { ...write(complete), body: "![Photo](../../assets/nope.png)" }),
    ).rejects.toThrow(/nope.png/);
    await expect(
      assertEntryWritable(source, write({ ...complete, cover: "/src/assets/photo.pdf" })),
    ).rejects.toThrow(/cannot be resolved as an image/);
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
    const { client } = await import("virtual:astronaut-cms/server");
    const local = await devBranch(project({}), client);
    const storage = createStorage({ id: 1, token: "", login: "test", signedInAt: 0, local });

    await expect(
      storage.saveEntry("posts", "hello", {
        data: {},
        body: "",
        format: "md",
        expectedVersion: null,
      }),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });
});

it("refuses a body for a data format instead of dropping it", async () => {
  await expect(
    assertEntryWritable(source, { ...write(complete), format: "json", body: "Dropped text" }),
  ).rejects.toThrow(/no body/);
});
