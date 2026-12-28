/** MDX as Markdown, with the static values of block components printed one way, at their depth. */
import { parseExpressionAt, tokTypes, type Comment, type Token } from "acorn";
import { mdxToMarkdown, type MdxJsxFlowElement } from "mdast-util-mdx";
import { mdxJsxToMarkdown } from "mdast-util-mdx-jsx";
import type { Nodes, Parents } from "mdast";
import type { Handle, Options } from "mdast-util-to-markdown";
import { descendants } from "@/shared/markdown-images";
import { attributeValue, isAttribute, printExpression } from "@/shared/mdx-attributes";
import { PRINT_WIDTH } from "@/shared/text-edits";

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

/** Components of a tight list, which a blank line would make a loose one. */
const tight = new WeakSet<Nodes>();

// Only blocks, since a line that starts with `{` breaks a component within a line.
const writeBlock: Handle = (node: MdxJsxFlowElement, parent: Parents | undefined, state, info) => {
  const { stack } = state;

  if (parent && (tight.has(parent) || (parent.type === "listItem" && !parent.spread)))
    tight.add(node);

  const depth = stack.filter((name) => name === "mdxJsxFlowElement").length;
  const attributes = node.attributes.map((attr) => layout(attr, "  ".repeat(depth)));
  const element = { ...node, attributes };

  const inContainer = stack.includes("blockquote") || stack.includes("listItem");
  const holdsMarkdown = descendants(node).some(({ type }) => type !== "mdxJsxFlowElement");

  if (node.children.length === 0 || (!holdsMarkdown && !inContainer))
    return writeElement(element, parent, state, info);

  // Formatters break indented Markdown, and anything indented in a list or quote.
  const empty = { ...element, children: [{ type: "html" as const, value: "" }] };
  const tags = writeElement(empty, parent, state, info);
  const end = tags.lastIndexOf("</");
  const gap = tight.has(node) ? "\n" : "\n\n";

  return [tags.slice(0, end).trimEnd(), state.containerFlow(node, info), tags.slice(end)].join(gap);
};

export const mdxToMarkdownExtensions: Options[] = [
  mdxToMarkdown(OPTIONS),
  { handlers: { mdxJsxFlowElement: Object.assign(writeBlock, { peek: () => "<" }) } },
];
