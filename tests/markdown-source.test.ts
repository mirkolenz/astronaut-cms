import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { mdxjs } from "micromark-extension-mdxjs";
import { mdxFromMarkdown } from "mdast-util-mdx";
import { toMarkdown } from "mdast-util-to-markdown";
import { createSourcePreserver, trimEdges } from "@/client/lib/markdown-source";

const preserveSource = createSourcePreserver(fromMarkdown);

describe("createSourcePreserver", () => {
  it("keeps the text and spacing of unedited blocks", () => {
    const source = "*a*\n\n\n* x\n* y\n\nold";

    expect(preserveSource(source, "_a_\n\n- x\n- y\n\nnew")).toBe("*a*\n\n\n* x\n* y\n\nnew");
  });

  it("keeps the text of a moved block", () => {
    expect(preserveSource("*a*\n\n__b__", "**b**\n\n_a_")).toBe("__b__\n\n*a*");
  });

  it("rewrites only the changed props of a component", () => {
    const preserveMdx = createSourcePreserver((text) =>
      fromMarkdown(text, { extensions: [mdxjs()], mdastExtensions: [mdxFromMarkdown()] }),
    );
    const source = '<Card\n  title="a"\n  tone="b"\n/>\n\ntext';

    expect(preserveMdx(source, '<Card title="c" tone="b" size={2} />\n\ntext')).toBe(
      '<Card\n  title="c"\n  tone="b" size={2}\n/>\n\ntext',
    );
  });

  it("falls back to the canonical text when new neighbors would merge", () => {
    expect(preserveSource("- a\n\ntext\n\n- b", "- a\n\n* b")).toBe("- a\n\n* b");
  });
});

it("writes a paragraph split at a space without encoded edge spaces", () => {
  const paragraph = (value: string) =>
    trimEdges({ type: "paragraph", children: [{ type: "text", value }] });

  expect(toMarkdown(paragraph("foo "))).toBe("foo\n");
  expect(toMarkdown(paragraph(" bar"))).toBe("bar\n");
});
