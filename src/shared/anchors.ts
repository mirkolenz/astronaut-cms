/**
 * Links within a page. An `anchor()` field names an id that a component renders,
 * a Markdown heading gets the id astro derives from its text, and a link to
 * `#id`, from a `link()` field or the Markdown, has to name one of them, since a
 * fragment that matches no element scrolls nowhere and nothing else would say so.
 *
 * Only the entry itself is searched. A link to another page, such as
 * `/services/#heating`, is not checked: which entry a URL renders is up to the
 * routes of the site, which the CMS does not know.
 */
import type { z } from "astro/zod";
import { diagnostic, type Diagnostic } from "@/shared/diagnostics";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";

const ANCHOR_MESSAGE = "Expected an anchor id without # or spaces, such as contact.";

export const ANCHOR_DESCRIPTION = "An element id, which a link in the same entry targets as #id.";

/** Whether a value can be an element id that a link reaches as `#value`. */
const isAnchor = (value: string): boolean => /^[^\s#]+$/.test(value);

/** Limits a string schema to anchor ids. */
export function anchorIds<T extends z.ZodType<string>>(schema: T): T {
  return schema.refine(isAnchor, ANCHOR_MESSAGE);
}

// The id a link within the page targets, decoded as a browser matches it, or
// null for a link elsewhere.
function fragment(link: string): string | null {
  // A fragment is the only relative reference a browser can resolve against an opaque base.
  const url = URL.parse(link, "about:blank");

  if (url?.protocol !== "about:" || !url.hash) return null;

  const id = url.hash.slice(1);

  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/**
 * Every link to `#id` among an entry's leaves that names none of its anchors,
 * and every anchor defined twice, which leaves a link to it ambiguous.
 */
export function checkAnchors(leaves: ResolvableLeaf[]): Diagnostic[] {
  const ids = new Set<string>();
  const diagnostics: Diagnostic[] = [];

  for (const leaf of leaves) {
    if (leaf.kind !== "anchor") continue;

    if (ids.has(leaf.value)) {
      diagnostics.push(
        diagnostic(
          `defines the anchor "${leaf.value}" again, which has to be unique on the page.`,
          leaf,
        ),
      );
    }

    ids.add(leaf.value);
  }

  let known: string | undefined;

  for (const leaf of leaves) {
    const id = leaf.kind === "link" ? fragment(leaf.value) : null;

    if (id === null || id.toLowerCase() === "top" || ids.has(id)) continue;

    known ??= ids.size
      ? `The anchors of this entry are ${[...ids].map((anchor) => `#${anchor}`).join(", ")}.`
      : "This entry defines no anchors. A prop that renders an id has to be declared with anchor().";
    diagnostics.push(
      diagnostic(`links to "#${id}", which no anchor of this entry defines. ${known}`, leaf),
    );
  }

  return diagnostics;
}
