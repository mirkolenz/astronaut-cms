import { describe, expect, it } from "vitest";
import { entryReferences, referenceSchema } from "@/shared/entry-references";
import type { FieldSchema } from "@/shared/field-schema";

const author = { type: "reference", collection: "team" } as const;

const schema: FieldSchema = {
  type: "object",
  shape: {
    title: { type: "string" },
    author,
    reviewers: { type: "array", element: author },
    pair: { type: "tuple", items: [{ type: "string" }, author] },
    byRole: { type: "record", value: author },
    hero: {
      type: "union",
      variants: [{ type: "string" }, { type: "object", shape: { by: author } }],
    },
  },
};

describe("entry references", () => {
  it("prunes a schema to its references and finds them in loaded data", () => {
    const pruned = referenceSchema(schema);

    expect(referenceSchema({ type: "object", shape: { title: { type: "string" } } })).toBeNull();
    expect(pruned).not.toHaveProperty("fields.title");

    const data = {
      title: "A",
      author: { collection: "team", id: "alice" },
      reviewers: ["bob", ""],
      pair: ["x", "carol"],
      byRole: { lead: "dave" },
      hero: { by: "erin" },
    };

    expect(pruned && entryReferences(pruned, data).map((ref) => ref.id)).toEqual([
      "alice",
      "bob",
      "carol",
      "dave",
      "erin",
    ]);
  });
});
