/**
 * A text field written as one paragraph of CommonMark, such as a list of
 * ingredients with a few words in bold, and rendered to the HTML of its inline
 * content when the site parses it. It takes emphasis, code, line breaks and
 * links with a safe URL. Blocks, images and raw HTML have no place inside a line
 * of text, so they are refused rather than dropped.
 */
import type { PhrasingContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toHast } from "mdast-util-to-hast";
import { toHtml } from "hast-util-to-html";
import type { z } from "zod";
import { isAllowedLink, LINK_MESSAGE } from "@/shared/links";

export const INLINE_MARKDOWN_DESCRIPTION =
  "One paragraph of Markdown: **bold**, *italic*, `code` and [links](https://example.com).";

// The inline content of a text, or null when it holds anything besides one paragraph.
function phrasing(text: string): PhrasingContent[] | null {
  const [first, ...rest] = fromMarkdown(text).children;

  if (!first) return [];

  return first.type === "paragraph" && rest.length === 0 ? first.children : null;
}

// Why an inline node may not be written, or null when it may, along with its children.
function violation(node: PhrasingContent): string | null {
  switch (node.type) {
    case "html":
      return "Raw HTML is not allowed in inline Markdown.";

    case "image":
    case "imageReference":
      return "Images are not allowed in inline Markdown.";

    case "link":
      if (!isAllowedLink(node.url)) return `The URL "${node.url}" is not allowed. ${LINK_MESSAGE}`;
  }

  return "children" in node ? firstViolation(node.children) : null;
}

const firstViolation = (nodes: PhrasingContent[]): string | null =>
  nodes.map(violation).find((message) => message !== null) ?? null;

/** Why a text is not inline Markdown the CMS accepts, or null when it is. */
export function inlineMarkdownIssue(text: string): string | null {
  const nodes = phrasing(text);

  return nodes
    ? firstViolation(nodes)
    : "Expected one paragraph of Markdown, without blocks such as lists or headings.";
}

/** Limits a string schema to inline Markdown, see {@link inlineMarkdownIssue}. */
export function inlineMarkdown<T extends z.ZodType<string>>(schema: T): T {
  return schema.check((ctx) => {
    const message = inlineMarkdownIssue(ctx.value);

    if (message) ctx.issues.push({ code: "custom", message, input: ctx.value });
  });
}

/** The HTML of an accepted text's inline content, without a wrapping paragraph. */
export function inlineMarkdownToHtml(text: string): string {
  // A root would put line breaks between its children, a paragraph keeps them inline.
  const paragraph = toHast({ type: "paragraph", children: phrasing(text) ?? [] });

  return toHtml("children" in paragraph ? paragraph.children : paragraph);
}
