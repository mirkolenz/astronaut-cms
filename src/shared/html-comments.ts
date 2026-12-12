/**
 * Whether raw HTML is one comment, such as `<!-- more -->`, with nothing in it
 * that ends it early ("-->", "--!>", or a "<!-->" that is closed right away).
 */
export function isComment(html: string): boolean {
  const text = html.trim();

  if (!text.startsWith("<!--") || !text.endsWith("-->")) return false;

  const inner = text.slice(4, -3);

  return (
    !inner.startsWith(">") &&
    !inner.startsWith("->") &&
    !inner.includes("-->") &&
    !inner.includes("--!>")
  );
}
