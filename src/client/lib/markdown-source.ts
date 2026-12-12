/**
 * Writes the body so that an edit changes the file only where it changed the
 * content. The editor serializes every block in one canonical style, but a
 * block that reads the same as one in the source keeps its source text, and two
 * such blocks that followed each other keep the lines between them. A block
 * whose components changed only in their props keeps its text too, with just
 * those props rewritten.
 */
import type { Heading, Nodes, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import type { MdxJsxAttribute } from "mdast-util-mdx";
import { isAttribute, isJsxElement, type JsxChild } from "@/shared/mdx-attributes";
import { applyEdits, type TextEdit } from "@/shared/text-edits";

type ParseMarkdown = (markdown: string) => Root;

interface Block {
  node: RootContent;
  /** The content without positions, to compare blocks written differently. */
  key: string;
  start: number;
  end: number;
  index: number;
}

const POSITIONAL = new Set(["position", "data"]);
const PROPS = new Set([...POSITIONAL, "attributes"]);

const contentKey = (node: Nodes | MdxJsxAttribute, ignored: ReadonlySet<string> = POSITIONAL) =>
  JSON.stringify(node, (key, value: unknown) => (ignored.has(key) ? undefined : value));

const span = (node: { position?: Nodes["position"] }): [number, number] | undefined => {
  const { start, end } = node.position ?? {};

  return start?.offset === undefined || end?.offset === undefined
    ? undefined
    : [start.offset, end.offset];
};

function blocksOf(markdown: string, parse: ParseMarkdown): Block[] | undefined {
  try {
    return parse(markdown).children.map((node, index) => {
      const [start, end] = span(node) ?? [0, 0];

      return { node, key: contentKey(node), start, end, index };
    });
  } catch {
    return undefined;
  }
}

/**
 * The edits that turn the props of `old` in `source` into those of `next`, taking each
 * changed prop's text from `canonical`. Undefined when a prop is no plain one or has no position.
 */
function attributeEdits(
  source: string,
  canonical: string,
  old: JsxChild,
  next: JsxChild,
): TextEdit[] | undefined {
  const [start] = span(old) ?? [];
  const olds = old.attributes;
  const news = next.attributes;

  if (
    start === undefined ||
    !olds.every((attr) => isAttribute(attr)) ||
    !news.every((attr) => isAttribute(attr))
  ) {
    return undefined;
  }

  const edits: TextEdit[] = [];
  const unused = new Map(olds.map((attr) => [attr.name, attr]));
  // New props follow the last one, or the name of an element without any.
  let end = start + 1 + (old.name?.length ?? 0);

  for (const attr of olds) end = span(attr)?.[1] ?? end;

  for (const attr of news) {
    const previous = unused.get(attr.name);
    const [from, to] = span(attr) ?? [];

    unused.delete(attr.name);

    if (previous && contentKey(previous) === contentKey(attr)) continue;

    const range: [number, number] | undefined = previous ? span(previous) : [end, end];

    if (from === undefined || !range) return undefined;

    const text = canonical.slice(from, to);

    edits.push({ start: range[0], end: range[1], text: previous ? text : ` ${text}` });
  }

  for (const attr of unused.values()) {
    const range = span(attr);

    if (!range) return undefined;

    // With the whitespace that set it apart.
    let from = range[0];

    while (from > 0 && source.charAt(from - 1).trim() === "") from--;

    edits.push({ start: from, end: range[1], text: "" });
  }

  return edits;
}

/**
 * The edits that turn the props of `old`'s components in `source` into those of
 * `next`, which reads the same otherwise. Undefined where {@link attributeEdits} is.
 */
function propEdits(
  source: string,
  canonical: string,
  old: Nodes,
  next: Nodes,
): TextEdit[] | undefined {
  const own =
    isJsxElement(old) && isJsxElement(next) ? attributeEdits(source, canonical, old, next) : [];

  if (!own) return undefined;

  const edits = [...own];
  const children = "children" in next ? next.children : [];

  for (const [index, child] of ("children" in old ? old.children : []).entries()) {
    const nextChild = children[index];
    const nested = nextChild && propEdits(source, canonical, child, nextChild);

    if (!nested) return undefined;

    edits.push(...nested);
  }

  return edits;
}

/** The source text of `old` with the props of `next`, if that reads as `next` does. */
function patchProps(
  source: string,
  canonical: string,
  old: Block,
  next: Block,
  parse: ParseMarkdown,
): string | undefined {
  const edits = propEdits(source, canonical, old.node, next.node);

  if (!edits) return undefined;

  // Every edit lies within the block.
  const text = applyEdits(source.slice(0, old.end), edits).slice(old.start);
  const [block, ...rest] = blocksOf(text, parse) ?? [];

  return block?.key === next.key && rest.length === 0 ? text : undefined;
}

/** Writes canonical markdown with the source text of its unedited blocks, parsing each source once. */
export function createSourcePreserver(
  parse: ParseMarkdown,
): (source: string, canonical: string) => string {
  let parsed: { source: string; blocks: Block[] | undefined } | undefined;

  return (source, canonical) => {
    if (parsed?.source !== source) parsed = { source, blocks: blocksOf(source, parse) };

    const original = parsed.blocks;
    const next = blocksOf(canonical, parse);

    if (!original || !next) return canonical;

    // Each block takes the first unused source block that reads the same, so a moved block keeps its text too.
    const unused = Map.groupBy(original, (block) => block.key);
    const matches = next.map((block) => unused.get(block.key)?.shift());
    // A block left over takes one that differs in props alone.
    const similar = Map.groupBy(
      unused.values().flatMap((blocks) => blocks),
      (block) => contentKey(block.node, PROPS),
    );
    const texts = next.map((block, index) => {
      const match = matches[index];

      if (match) return source.slice(match.start, match.end);

      const candidate = similar.get(contentKey(block.node, PROPS))?.shift();
      const patched = candidate && patchProps(source, canonical, candidate, block, parse);

      if (patched === undefined) return canonical.slice(block.start, block.end);

      matches[index] = candidate;

      return patched;
    });
    let result = texts[0] ?? "";

    for (let index = 1; index < next.length; index++) {
      const [before, block] = [next[index - 1]!, next[index]!];
      const [previous, match] = [matches[index - 1], matches[index]];
      const kept = previous && match && match.index === previous.index + 1;
      const gap = kept
        ? source.slice(previous.end, match.start)
        : canonical.slice(before.end, block.start);
      const text = texts[index]!;

      // New neighbors in source form can read as one, such as two lists with the same marker.
      if (!kept && (previous || match)) {
        const pair = blocksOf(texts[index - 1] + gap + text, parse);

        if (pair?.length !== 2 || pair[0]!.key !== before.key || pair[1]!.key !== block.key)
          return canonical;
      }

      result += gap + text;
    }

    return result;
  };
}

// The children with the text at `index` changed by `trim`, the same array when there is none.
function trimText(
  children: PhrasingContent[],
  index: number,
  trim: (value: string) => string,
): PhrasingContent[] {
  const child = children[index];

  return child?.type === "text"
    ? children.with(index, { ...child, value: trim(child.value) })
    : children;
}

/**
 * A paragraph or heading without the spaces at its edges, which Markdown ignores
 * there and would be written as `&#x20;`, such as those a line split at a space leaves.
 */
export function trimEdges<T extends Paragraph | Heading>(node: T): T {
  const start = trimText(node.children, 0, (value) => value.trimStart());
  const children = trimText(start, start.length - 1, (value) => value.trimEnd());

  return children === node.children ? node : { ...node, children };
}
