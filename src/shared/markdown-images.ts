import type { Nodes } from "mdast";

/** Every node of a tree, the tree itself included, in document order. */
export function* descendants(tree: Nodes): Generator<Nodes> {
  const stack: Nodes[] = [tree];

  for (let node = stack.pop(); node; node = stack.pop()) {
    yield node;

    if ("children" in node) stack.push(...node.children.toReversed());
  }
}

/**
 * The URLs a parsed body embeds as markdown images, inline (`![alt](url)`) or
 * through a definition (`![alt][id]`). Read off the tree rather than matched, so
 * an image in a code block is not one.
 */
export function imageUrls(tree: Nodes): string[] {
  const urls: string[] = [];
  const referenced = new Set<string>();
  const definitions = new Map<string, string>();

  for (const node of descendants(tree)) {
    if (node.type === "image") urls.push(node.url);
    if (node.type === "imageReference") referenced.add(node.identifier);
    if (node.type === "definition") definitions.set(node.identifier, node.url);
  }

  return [...urls, ...referenced.values().flatMap((id) => definitions.get(id) ?? [])];
}
