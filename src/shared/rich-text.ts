import type { z } from "astro/zod";
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toHast } from "mdast-util-to-hast";
import { toHtml } from "hast-util-to-html";
import type { RichTextMode } from "@/shared/field-schema";
import { isAllowedLink, LINK_MESSAGE } from "@/shared/links";

const labels: Partial<Record<Nodes["type"], string>> = {
  code: "code block",
  definition: "link definition",
  html: "HTML",
  imageReference: "image reference",
  linkReference: "link reference",
  thematicBreak: "horizontal rule",
};

function violation(node: Nodes): string | undefined {
  switch (node.type) {
    case "text":
    case "break":
    case "inlineCode":
      return;
    case "link":
      if (!isAllowedLink(node.url)) return `Invalid link "${node.url}". ${LINK_MESSAGE}`;
      break;
    case "root":
    case "paragraph":
    case "strong":
    case "emphasis":
    case "heading":
    case "blockquote":
    case "list":
    case "listItem":
      break;
    default:
      return `Unsupported rich text content: ${labels[node.type] ?? node.type}.`;
  }

  for (const child of node.children) {
    const message = violation(child);

    if (message) return message;
  }

  return undefined;
}

/** Both the original Zod transform and the CMS's source validator use this grammar. */
export function parseRichText(
  text: string,
  mode: RichTextMode,
  ctx: z.core.ParsePayload<unknown>,
): Root | undefined {
  const tree = fromMarkdown(text);
  const [first, second] = tree.children;

  const message =
    mode === "inline" && (second || (first && first.type !== "paragraph"))
      ? "Expected one paragraph of inline text."
      : violation(tree);

  if (!message) return tree;

  ctx.issues.push({ code: "custom", message, input: text });
  return undefined;
}

export function richTextToHtml(tree: Root, mode: RichTextMode): string {
  const first = tree.children[0];

  if (mode === "inline" && first?.type === "paragraph") {
    const paragraph = toHast(first);

    return toHtml("children" in paragraph ? paragraph.children : paragraph);
  }

  return toHtml(toHast(tree));
}
