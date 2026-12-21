/**
 * The references a rename updates in the same commit, each rewritten through the structure it was
 * read from: a field, a component prop, a markdown image. A textual mention is left as it is.
 */
import type { Handle } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";
import { client as config, components } from "virtual:astronaut-cms/server";
import { parseBody } from "@/shared/body-validation";
import { findComponent } from "@/shared/component-lookup";
import { isRecord, objectShape, type FieldSchema } from "@/shared/field-schema";
import {
  attributeSource,
  attributeValue,
  isAttribute,
  isJsxElement,
} from "@/shared/mdx-attributes";
import { descendants } from "@/shared/markdown-images";
import { markdownImageUrl, mediaPath, mediaRef } from "@/shared/media";
import { isMedia, type Target } from "@/shared/references";
import { isAsset, mapResolvableLeaves, type LeafVisitor } from "@/shared/resolvable-leaves";
import type { CollectionManifestEntry, EntryContent } from "@/shared/types";
import { applyEdits, type TextEdit } from "@/shared/text-edits";
import type { EntryEdit } from "@/server/storage/types";

/**
 * What a leaf naming `from` holds once it is renamed to `to`, a new id or a path
 * in the same library. A file reference keeps its form, relative where it was.
 */
export function renamed(from: Target, to: string, base: string): LeafVisitor {
  if (!isMedia(from)) {
    return (leaf) =>
      leaf.kind === "reference" && leaf.collection === from.collection && leaf.value === from.id
        ? to
        : undefined;
  }

  const location = { library: from.library, path: to };

  return (leaf) => {
    const current = isAsset(leaf) ? mediaPath(leaf.value, config.media, base) : null;

    if (current?.library !== from.library || current.path !== from.path) return undefined;

    return location.library === "repo" && !leaf.value.startsWith("/")
      ? markdownImageUrl(location, config.media, base)
      : mediaRef(location, config.media);
  };
}

/** What a relative library reference written in `from` reads as once its entry is at `to`. */
export function rebased(from: string, to: string): LeafVisitor {
  return (leaf) => {
    const location =
      isAsset(leaf) && !leaf.value.startsWith("/")
        ? mediaPath(leaf.value, config.media, from)
        : null;

    if (location?.library !== "repo") return undefined;

    const next = markdownImageUrl(location, config.media, to);

    return next === leaf.value ? undefined : next;
  };
}

/** Serialize only the destination, keeping the original label, title and surrounding Markdown. */
function destination(url: string): string {
  return toMarkdown(
    { type: "image", url },
    {
      unsafe: [{ character: "|" }],
      handlers: {
        image(_, __, state) {
          const literal = /\s/u.test(url);
          const exit = state.enter(literal ? "destinationLiteral" : "destinationRaw");
          const safe = state.safe(url, { before: literal ? "<" : "(", after: literal ? ">" : ")" });

          exit();

          return literal ? `<${safe}>` : safe;
        },
      },
    },
  ).trimEnd();
}

/**
 * `body` with every image, definition and component prop `visit` replaces a
 * leaf of respelled in place, and everything around them as it was.
 */
function rewriteBody(entry: EntryContent, visit: LeafVisitor): string {
  const destinations = new WeakMap<object, Omit<TextEdit, "text">>();
  const capture: Handle = function (token) {
    const node = this.stack.at(-1);

    if (node) destinations.set(node, { start: token.start.offset, end: token.end.offset });
  };
  const root = parseBody(entry.body, entry.format, [
    { exit: { resourceDestination: capture, definitionDestination: capture } },
  ]);
  const edits: TextEdit[] = [];

  for (const node of root ? descendants(root) : []) {
    const range = destinations.get(node);

    if (range && (node.type === "image" || node.type === "definition")) {
      const url = visit({ kind: "image", value: node.url, path: ["markdown image"] });

      if (url !== undefined) edits.push({ ...range, text: destination(url) });
    }

    if (!isJsxElement(node)) continue;

    const shape: Record<string, FieldSchema> =
      objectShape(node.name ? findComponent(node.name, components)?.props : undefined) ?? {};

    for (const attr of node.attributes.filter((attribute) => isAttribute(attribute))) {
      const field = shape[attr.name];

      if (!field) continue;

      const value = attributeValue(attr);
      const start = attr.position?.start.offset;
      const end = attr.position?.end.offset;

      if (!value.known || start === undefined || end === undefined) continue;

      const next = mapResolvableLeaves(field, value.value, visit);

      if (next === value.value) continue;

      edits.push({ start, end, text: attributeSource(attr.name, next) });
    }
  }

  return applyEdits(entry.body, edits);
}

/**
 * `entry` with every leaf `visit` replaces respelled, null where it replaces none:
 * {@link renamed} for a rename of what it references, {@link rebased} for a move of the entry itself.
 */
export function rewriteEntry(
  col: CollectionManifestEntry,
  entry: EntryContent,
  visit: LeafVisitor,
): EntryEdit | null {
  const mapped = col.schema ? mapResolvableLeaves(col.schema, entry.data, visit) : entry.data;
  const data = isRecord(mapped) ? mapped : entry.data;
  const body = rewriteBody(entry, visit);

  return data === entry.data && body === entry.body
    ? null
    : { ...entry, collection: col.name, data, body };
}
