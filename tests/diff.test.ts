import { describe, expect, it } from "vitest";
import { diffRows, type DiffRow } from "@/client/lib/diff";

const format = (rows: DiffRow[]) =>
  rows.map((row) =>
    row.type === "gap"
      ? row.count
      : row.type[0] + row.segments.map((s) => (s.changed ? `[${s.text}]` : s.text)).join(""),
  );

describe("unified diff", () => {
  const before = "1\n2\n3\n4\n5\nthe old end\n";

  it("collapses unchanged lines and marks the changed words", () => {
    const after = "1\n2\n3\n4\n5\nthe new end\n\nmore";

    expect(format(diffRows(before, after))).toEqual([
      2,
      "s3",
      "s4",
      "s5",
      "rthe [old] end",
      "athe [new] end",
      "a",
      "a[more]",
    ]);
    expect(diffRows(before, after, true)).toHaveLength(9);
  });

  it("replaces a text too different to compare as a whole", () => {
    expect(diffRows("", "a\n".repeat(2001))).toHaveLength(2001);
  });

  it("ignores a final newline and shows a new text as added", () => {
    expect(format(diffRows(before, before.trimEnd()))).toEqual([6]);
    expect(format(diffRows("", "a\nb"))).toEqual(["aa", "ab"]);
  });
});
