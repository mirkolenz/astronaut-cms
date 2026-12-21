import { describe, expect, it } from "vitest";
import { reviewChange } from "@/server/change-review";
import { blogCollection, authorsCollection } from "@tests/fixtures/collections";

const collections = { blogCollection, authorsCollection };

describe("change review", () => {
  it("keeps the original source while separating fields and body", () => {
    const before = "---\ntitle: Old\n---\nFirst";
    const after = "---\ntitle: New\n---\nSecond";
    const source = { before: { text: before }, after: { text: after } };
    const result = reviewChange(collections, "src/content/blog/post.md", source);

    expect(result).toMatchObject({
      ...source,
      fields: [
        { field: "title", before: "Old", after: "New" },
        { before: "First", after: "Second" },
      ],
    });
  });

  it("isolates edits to a shared file and shows reordering", () => {
    const result = reviewChange(collections, "src/data/authors.json", {
      before: { text: '{"a":{"name":"Jane"},"b":{"name":"John"}}' },
      after: { text: '{"b":{"name":"John"},"a":{"name":"Janet"}}' },
    });

    expect(result.fields).toMatchObject([
      { record: "a", field: "name", before: "Jane", after: "Janet" },
      { order: true, before: "a\nb", after: "b\na" },
    ]);
  });

  it("does not describe unreadable content as a deleted field", () => {
    const before = { text: "---\ntitle: Old\n---\nFirst" };
    const after = { url: "https://example.org/large" };

    expect(reviewChange(collections, "src/content/blog/post.md", { before, after }).fields).toEqual(
      [],
    );
  });

  it("falls back to the full file on malformed content", () => {
    const after = { text: "{" };

    expect(reviewChange(collections, "src/data/authors.json", { after })).toEqual({
      after,
      fields: [],
    });
  });
});
