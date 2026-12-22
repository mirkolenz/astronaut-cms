import type { Definition, Nodes } from "mdast";
import { isAbsoluteUrl } from "@/shared/url";

/**
 * The path a markdown destination names, percent decoded as astro resolves it.
 * An absolute URL stays as it is, being decoded where it is read as a key.
 */
export function decodedUrl(url: string): string {
  if (isAbsoluteUrl(url)) return url;

  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

/** The destination naming `path`, the inverse of {@link decodedUrl}. */
export const encodedUrl = (path: string): string =>
  isAbsoluteUrl(path) ? path : path.replaceAll("%", "%25");

/** Every node of a tree, the tree itself included, in document order. */
export function* descendants(tree: Nodes): Generator<Nodes> {
  const stack: Nodes[] = [tree];

  for (let node = stack.pop(); node; node = stack.pop()) {
    yield node;

    if ("children" in node) stack.push(...node.children.toReversed());
  }
}

/** The definition each label resolves to, which for a repeated label is the first, as in CommonMark. */
export function effectiveDefinitions(tree: Nodes): Map<string, Definition> {
  const definitions = new Map<string, Definition>();

  for (const node of descendants(tree)) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
  }

  return definitions;
}

/**
 * The {@link decodedUrl}s a parsed body embeds as markdown images, inline (`![alt](url)`) or
 * through a definition (`![alt][id]`). Read off the tree rather than matched, so
 * an image in a code block is not one.
 */
export function imageUrls(tree: Nodes): string[] {
  const urls: string[] = [];
  const referenced = new Set<string>();

  for (const node of descendants(tree)) {
    if (node.type === "image") urls.push(node.url);

    if (node.type === "imageReference") referenced.add(node.identifier);
  }

  const definitions = effectiveDefinitions(tree);

  return [...urls, ...[...referenced].flatMap((id) => definitions.get(id)?.url ?? [])].map(
    decodedUrl,
  );
}
