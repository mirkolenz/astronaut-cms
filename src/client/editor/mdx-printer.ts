/** MDX as Markdown, with the static values of block components printed one way, at their depth. */
import { parseExpressionAt, tokTypes, type Comment, type Token } from "acorn";
import { mdxToMarkdown, type MdxJsxFlowElement } from "mdast-util-mdx";
import { mdxJsxToMarkdown } from "mdast-util-mdx-jsx";
import type { Handle, Options } from "mdast-util-to-markdown";
import { attributeValue, isAttribute, printExpression } from "@/shared/mdx-attributes";

const PRINT_WIDTH = 80;

function layout(
  attr: MdxJsxFlowElement["attributes"][number],
  indent: string,
): MdxJsxFlowElement["attributes"][number] {
  if (!isAttribute(attr) || typeof attr.value !== "object" || !attr.value) return attr;

  const parsed = attributeValue(attr);

  // What only a runtime reads stays as written.
  if (!parsed.known) return attr;

  const comments: Comment[] = [];
  const tokens: Token[] = [];
  const options = { ecmaVersion: "latest", onComment: comments, onToken: tokens } as const;

  parseExpressionAt(attr.value.value, 0, options);

  // So do comments and templates, which a reprint would lose.
  if (comments.length > 0 || tokens.some(({ type }) => type === tokTypes.backQuote)) return attr;

  // The serializer indents the attribute, and its further lines, by two more columns.
  const value = printExpression(parsed.value, PRINT_WIDTH - 2, attr.name.length + 3, indent);

  return { ...attr, value: { type: "mdxJsxAttributeValueExpression", value } };
}

const OPTIONS = { quoteSmart: true, printWidth: PRINT_WIDTH };

const writeElement = mdxJsxToMarkdown(OPTIONS).handlers!.mdxJsxFlowElement!;

// Only blocks, since a line that starts with `{` breaks a component within a line.
const writeBlock: Handle = (node: MdxJsxFlowElement, parent, state, info) => {
  const { stack } = state;
  const container = Math.max(stack.lastIndexOf("blockquote"), stack.lastIndexOf("listItem"));
  const depth = stack.slice(container + 1).filter((name) => name === "mdxJsxFlowElement").length;
  const attributes = node.attributes.map((attr) => layout(attr, "  ".repeat(depth)));

  return writeElement({ ...node, attributes }, parent, state, info);
};

export const mdxToMarkdownExtensions: Options[] = [
  mdxToMarkdown(OPTIONS),
  { handlers: { mdxJsxFlowElement: Object.assign(writeBlock, { peek: () => "<" }) } },
];
