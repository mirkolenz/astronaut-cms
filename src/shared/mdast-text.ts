/** The parts of an mdast node its text is read from. */
interface TextNode {
  type: string;
  value?: string;
  children?: readonly TextNode[];
}

/** The text a node renders, which astro derives a heading's id from. */
export function textOf(node: TextNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";

  return (node.children ?? []).map(textOf).join("");
}
