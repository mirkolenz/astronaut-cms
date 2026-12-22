import { describe, expect, it } from "vitest";
import { mentionTest } from "@/shared/mention-filter";
import { mentionedPaths, scanEntries } from "@/shared/mentions";
import type { Target } from "@/shared/references";
import { blogCollection } from "@tests/fixtures/collections";
import { s3Media } from "@tests/fixtures/media";

const hits = (target: Target, text: string): boolean => mentionTest([target])(text);

const file = (path: string): Target => ({ library: "repo", path });

describe("mention filter", () => {
  it.each([
    ["my_cover.png", "![a](/src/assets/my\\_cover.png)"],
    ["my_cover.png", "see /src/assets/my&#95;cover.png"],
    ["a*b.png", "see /src/assets/a&#42;b.png"],
    ["café.png", '<Figure src="/src/assets/caf&eacute;.png" />'],
    ["über.pdf", "/src/assets/%C3%BCber.pdf"],
    ["über.pdf", '{"file": "\\/src\\/assets\\/\\u{fc}ber.pdf"}'],
    ["über.pdf", "/src/assets/u\\u{308}ber.pdf"],
    ["it's.png", "cover: '/src/assets/it''s.png'"],
    ["long-name.png", 'cover: "/src/assets/long-\\\n  name.png"'],
    ["my talk (1).pdf", "cover: >-\n  /src/assets/my\n  talk (1).pdf"],
  ])("finds %s however it is escaped, encoded or folded", (path, text) => {
    expect(hits(file(path), text)).toBe(true);
  });

  it("passes over a text that does not name the target", () => {
    expect(hits(file("gallery/cover.png"), "![a](/src/assets/other.png)")).toBe(false);
    expect(hits({ collection: "team", id: "priya" }, "author: priya")).toBe(true);
    expect(hits({ collection: "team", id: "priya" }, "author: alex")).toBe(false);
  });
});

const config = {
  components: {},
  media: s3Media(),
  collections: {
    posts: {
      ...blogCollection,
      schema: { type: "object" as const, shape: { cover: { type: "image" as const } } },
    },
  },
};

describe("encoded file names", () => {
  it.each([
    ["repo", "![a](../../assets/a%2Ejpg)"],
    ["repo", "![a](../../assets/a&period;jpg)"],
    ["repo", "[a](/src/assets/a%2Ejpg)"],
    ["repo", "[a](/src/assets/a&period;jpg)"],
    ["repo", "See /src/assets/a%2Ejpg."],
    ["repo", "See /src/assets/a&period;jpg."],
    ["s3", "---\ncover: https://cdn.example.com/a%2Ejpg\n---\n"],
  ] as const)("reads and parses a %s file written as %j", async (library, text) => {
    const target = { library, path: "a.jpg" };
    const entries = [{ collection: "posts", id: "a", format: "md" as const }];
    const source = { path: "src/content/blog/a.md", text, entries };

    expect(hits(target, text)).toBe(true);
    await expect(scanEntries(config, [source], [target])).resolves.toMatchObject([
      { mentions: [{ target }] },
    ]);
  });

  // YAML keeps a character reference as written, so only the cleanup of an object store counts it.
  it("counts a character reference in frontmatter toward what a cleanup keeps", async () => {
    const text = "---\ncover: https://cdn.example.com/a&period;jpg\n---\n";
    const entries = [{ collection: "posts", id: "a", format: "md" as const }];
    const source = { path: "src/content/blog/a.md", text, entries };

    await expect(mentionedPaths(config, [source], "s3", ["a.jpg", "b.jpg"])).resolves.toEqual([
      "a.jpg",
    ]);
  });
});
