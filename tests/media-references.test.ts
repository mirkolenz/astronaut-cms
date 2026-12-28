import { describe, expect, it, vi } from "vitest";
import { client } from "virtual:astronaut-cms/server";
import { entryMentions, scanFile } from "@/shared/mentions";
import { validateBody } from "@/shared/body-validation";
import { ContentValidationError } from "@/shared/diagnostics";
import { rebased, renamed, rewriteEntry } from "@/server/rewrite";
import {
  blockingReferences,
  draftSource,
  mediaUsage,
  OWN_DRAFT,
  PUBLISHED,
  referenceIndex,
  referencesTo,
  danglingReferences,
  type ScannedEntry,
  type Target,
} from "@/shared/references";
import type { EntryContent } from "@/shared/types";
import { globCollection } from "@tests/fixtures/collections";

vi.mock("virtual:astronaut-cms/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("virtual:astronaut-cms/server")>();
  const { s3Media } = await import("@tests/fixtures/media");
  const media = s3Media();

  return {
    ...original,
    client: {
      ...original.client,
      media: {
        ...media,
        s3: media.s3 && { ...media.s3, publicUrl: "http://localhost:9000/media" },
      },
    },
  };
});

// What may be deleted, and what a rename rewrites, is decided by two kinds of
// evidence: a schema field, a component prop or a markdown image that declares
// a value to be an asset or a reference, and a body that merely mentions a path.

const site = { media: client.media, components: client.components };

const posts = globCollection("**/*.mdx", "src/content/blog", {
  schema: {
    type: "object",
    shape: { cover: { type: "image" }, author: { type: "reference", collection: "team" } },
  },
});

const hello: EntryContent = {
  id: "hello",
  path: "src/content/blog/hello.mdx",
  format: "mdx",
  data: { cover: "/src/assets/cover.png", author: "priya" },
  body: [
    "Prose with ![alt](../../assets/inline.png) and a note on /src/assets/%C3%BCber.pdf.",
    "",
    '<Figure src="/src/assets/cover.png" alt="Cover" />',
    "",
    '<Quote cite="/src/assets/my talk (1).pdf" />',
  ].join("\n"),
};

const scanned = (entry: EntryContent): ScannedEntry => ({
  entry: { id: entry.id, collection: "posts", format: entry.format, path: entry.path },
  mentions: entryMentions(posts, entry, site),
});

it("finds what one version of a file references of the targets", async () => {
  const text = "---\ncover: /src/assets/cover.png\nauthor: priya\n---\n";
  const targets: Target[] = [
    { library: "repo", path: "cover.png" },
    { library: "repo", path: "other.png" },
  ];
  const scan = (path: string) => scanFile({ ...site, collections: { posts } }, path, text, targets);

  expect(await scan(hello.path)).toMatchObject([
    { entry: { collection: "posts", id: "hello" }, mentions: [{ where: ["cover"] }] },
  ]);
  expect(await scan("README.md")).toEqual([]);

  // A source file goes by its name, as in every other scan.
  const pages = {
    ...posts,
    loaderType: "source" as const,
    loaderFileName: "src/pages/index.astro",
  };

  expect(
    await scanFile(
      { ...site, collections: { pages } },
      pages.loaderFileName,
      '<img src="/src/assets/cover.png">',
      targets,
    ),
  ).toMatchObject([{ entry: { collection: "pages", id: "index.astro" } }]);
});

// Such a value may mean something else, so a rename only warns of it.
it("reports a reference in a value that no variant accepts, but does not rewrite it", () => {
  const col = globCollection("**/*.md", "src/content/blog", {
    schema: {
      type: "object",
      shape: {
        by: {
          type: "union",
          discriminator: "kind",
          variants: [
            {
              type: "object",
              shape: {
                kind: { type: "literal", value: "member" },
                name: { type: "reference", collection: "team" },
              },
            },
          ],
        },
      },
    },
  });
  const data = { by: { kind: "legacy", name: "priya" } };
  const entry: EntryContent = { ...hello, data, body: "" };
  const rename = renamed({ collection: "team", id: "priya" }, "maya", entry.path);

  expect(entryMentions(col, entry, site)).toMatchObject([
    { where: ["by", "name"], declared: false },
  ]);
  expect(rewriteEntry(col, entry, rename)).toBeNull();
});

const own = new Map([[OWN_DRAFT, [scanned(hello)]]]);

describe("references", () => {
  it("files fields, props, images, entry references and textual mentions under their targets", () => {
    const index = referenceIndex(own);

    expect(referencesTo(index, { library: "repo", path: "cover.png" })).toEqual([
      expect.objectContaining({ where: ["cover"], declared: true }),
      expect.objectContaining({ where: ['<Figure> prop "src"'], declared: true }),
    ]);
    expect(referencesTo(index, { library: "repo", path: "inline.png" })).toEqual([
      expect.objectContaining({ where: ["markdown image"], declared: true }),
    ]);
    expect(referencesTo(index, { library: "repo", path: "über.pdf" })).toEqual([
      expect.objectContaining({ where: ["body"], declared: false }),
    ]);
    expect(referencesTo(index, { library: "repo", path: "my talk (1).pdf" })).toEqual([
      expect.objectContaining({ where: ["body"], declared: false }),
    ]);
    expect(referencesTo(index, { collection: "team", id: "priya" })).toEqual([
      expect.objectContaining({ entryId: "hello", where: ["author"], declared: true }),
    ]);
  });

  it.each(["photo.png", `${"long-".repeat(50)}name.png`])(
    "finds the store URL prose mentions, port and all, however long: %s",
    (path) => {
      // A body that does not parse is read as prose, emphasis markers and all.
      const body = `{ See **http://localhost:9000/media/${path}**.`;

      expect(entryMentions(posts, { ...hello, body, data: {} }, site)).toEqual([
        { target: { library: "s3", path }, where: ["body"], declared: false },
      ]);
    },
  );

  it("counts site media separately without blocking removal or hiding unused files", () => {
    const index = referenceIndex(own);
    const paths = ["cover.png", "gallery/photo.jpg", "unused.jpg"];
    const used = mediaUsage(
      index,
      "repo",
      paths,
      ({ library, path }) => library === "repo" && path.startsWith("gallery/"),
    );

    expect([...used]).toEqual([
      ["cover.png", { count: 2, site: false }],
      ["gallery/photo.jpg", { count: 0, site: true }],
    ]);
    expect(referencesTo(index, { library: "repo", path: "gallery/photo.jpg" })).toEqual([]);
    expect(mediaUsage(index, "repo", paths).has("gallery/photo.jpg")).toBe(false);
  });

  // Prose is enough to keep a file, never enough to call an entry broken.
  it("reports a declared reference to a missing file, but not a textual one", () => {
    const index = referenceIndex(own);

    expect(danglingReferences(index, "repo", ["cover.png", "über.pdf"])).toEqual([
      expect.objectContaining({ path: "inline.png", where: ["markdown image"] }),
    ]);
    expect(danglingReferences(index, "s3", [])).toEqual([]);
  });

  it("blocks a deletion by anything but the entry itself, another draft too", () => {
    const index = referenceIndex(
      new Map([
        [OWN_DRAFT, []],
        [PUBLISHED, [scanned(hello)]],
      ]),
    );
    // Only an object store is changed outside the changeset.
    const cover = { library: "s3" as const, path: "cover.png" };
    const shown: EntryContent = {
      ...hello,
      body: "![a](http://localhost:9000/media/cover.png)",
      data: {},
    };
    const published = referenceIndex(new Map([[PUBLISHED, [scanned(shown)]]]));

    expect(referencesTo(published, cover).map((reference) => reference.live)).toEqual([true]);
    expect(referencesTo(index, { collection: "team", id: "priya" })).toEqual([]);

    const drafted = referencesTo(
      referenceIndex(new Map([[draftSource("ada"), [scanned(shown)]]])),
      cover,
    );

    expect(drafted.map((reference) => reference.draft)).toEqual(["ada"]);
    expect(blockingReferences(cover, drafted)).toEqual(drafted);

    const self = { collection: "posts", id: "hello" };
    const own = [{ collection: "posts", entryId: "hello", where: ["related"], declared: true }];

    expect(blockingReferences(self, own)).toEqual([]);
  });
});

describe("rewriting references", () => {
  it("respells every declared reference to a renamed file in its own form", () => {
    const rename = (from: Target, to: string) =>
      rewriteEntry(posts, hello, renamed(from, to, hello.path));
    const moved = rename({ library: "repo", path: "cover.png" }, "new cover.png");

    expect(moved?.data.cover).toBe("/src/assets/new cover.png");
    expect(moved?.body).toBe(
      hello.body.replace('src="/src/assets/cover.png"', 'src="/src/assets/new cover.png"'),
    );

    const image = rename({ library: "repo", path: "inline.png" }, "a (1).png");

    expect(image?.body).toContain("![alt](<../../assets/a (1).png>)");
    expect(image?.data).toBe(hello.data);
  });

  it.each([
    [
      "adds an element",
      'lone ` <Figure src="/src/assets/cover.png" alt="A" />',
      "a`<img src='x' onerror='alert(1)' />.png",
    ],
    [
      "splits a cell",
      '| a |\n| - |\n| <Figure src="/src/assets/cover.png" alt="A" /> |',
      "a|b.png",
    ],
    ["loses an image", "lone ` ![a](/src/assets/cover.png)", "a`b c.png"],
  ])("refuses a name that %s", (_, body, to) => {
    const visit = renamed({ library: "repo", path: "cover.png" }, to, hello.path);

    expect(() => rewriteEntry(posts, { ...hello, body }, visit)).toThrow(ContentValidationError);
  });

  it("respells only the renamed literal of a hand formatted prop", () => {
    const body = `<Figure
  src={
    /* first */
    '/src/assets/cover.png'
  }
/>`;
    const visit = renamed({ library: "repo", path: "cover.png" }, "new.png", hello.path);

    expect(rewriteEntry(posts, { ...hello, body }, visit)?.body).toBe(
      body.replace("'/src/assets/cover.png'", '"/src/assets/new.png"'),
    );
  });

  it("keeps Markdown entity names literal in image destinations and definitions", () => {
    const body =
      "![one](../../assets/inline.png 'label') ![two][ref]\n\n[ref]: ../../assets/inline.png";
    const to = "a )&copy;.png";
    const visit = renamed({ library: "repo", path: "inline.png" }, to, hello.path);
    const updated = rewriteEntry(posts, { ...hello, body }, visit)!;

    expect(updated.body).toContain("'label'");
    expect(validateBody(updated.body, hello.format, {}).images).toEqual([
      `../../assets/${to}`,
      `../../assets/${to}`,
    ]);
  });

  // Markdown encodes a space or a letter beyond ASCII, which astro decodes to find the file.
  it("follows a rename of a file a percent encoded destination names", () => {
    const body = "![a](../../assets/my%20photo.png) ![b](../../assets/M%C3%BCller.png)";
    const entry = { ...hello, body };
    const rename = (from: string, to: string) =>
      rewriteEntry(posts, entry, renamed({ library: "repo", path: from }, to, entry.path))?.body;

    expect(rename("my photo.png", "new photo.png")).toContain("![a](<../../assets/new photo.png>)");
    expect(rename("Müller.png", "100%20.png")).toContain("![b](../../assets/100%2520.png)");
    expect(entryMentions(posts, entry, site)).toContainEqual(
      expect.objectContaining({
        target: { library: "repo", path: "my photo.png" },
        declared: true,
      }),
    );
  });

  // A rename into another directory would otherwise break the entry's own relative images.
  it("re-bases an entry's relative references onto the file it moves to", () => {
    const rebase = (path: string) => rewriteEntry(posts, hello, rebased(hello.path, path));

    expect(rebase("src/content/blog/2026/hello.mdx")?.body).toContain(
      "![alt](../../../assets/inline.png)",
    );
    expect(rebase("src/content/blog/goodbye.mdx")).toBeNull();
  });

  it("renames an entry reference and leaves an entry without one alone", () => {
    const rename = (id: string, to: string) =>
      rewriteEntry(posts, hello, renamed({ collection: "team", id }, to, hello.path));

    expect(rename("priya", "priya-k")?.data.author).toBe("priya-k");
    expect(rename("omar", "omar-k")).toBeNull();
  });

  it("still rewrites the data of an entry whose body does not parse", () => {
    const broken = { ...hello, body: "{ unclosed" };
    const renamedAuthor = rewriteEntry(
      posts,
      broken,
      renamed({ collection: "team", id: "priya" }, "priya-k", hello.path),
    );

    expect(renamedAuthor?.data.author).toBe("priya-k");
    expect(renamedAuthor?.body).toBe("{ unclosed");
  });
});
