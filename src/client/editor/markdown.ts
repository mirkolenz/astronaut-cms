/** The Markdown of the editors. Content without a node becomes a raw node, so nothing is lost. */
import type {
  Delete,
  Emphasis,
  Html,
  Image,
  ImageReference,
  List,
  Nodes,
  PhrasingContent,
  Root,
  RootContent,
  Strong,
  Text,
} from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown, gfmFootnoteToMarkdown } from "mdast-util-gfm-footnote";
import { mdxFromMarkdown, type MdxJsxFlowElement } from "mdast-util-mdx";
import { defaultHandlers, toMarkdown, type Options } from "mdast-util-to-markdown";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { mdxjs } from "micromark-extension-mdxjs";
import {
  $createNodeSelection,
  $createParagraphNode,
  $getEditor,
  $getState,
  $isLineBreakNode,
  $setState,
  LineBreakNode,
  NODE_STATE_KEY,
  ParagraphNode,
  booleanValue,
  configExtension,
  createState,
  defineExtension,
  type AnyLexicalExtension,
  type LexicalNode,
  type NodeSelection,
} from "lexical";
import { $getExtensionOutput } from "@lexical/extension";
import { $isListNode, ListExtension, ListNode } from "@lexical/list";
import {
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
  MdastHeadingExtension,
  MdastLinkExtension,
  MdastListExtension,
  MdastQuoteContainerExtension,
  type MdastExportContext,
  type MdastImportContext,
} from "@lexical/mdast";
import {
  $isHeadingNode,
  HeadingNode,
  QuoteContainerReplacementExtension,
} from "@lexical/rich-text";
import { $dfs, $getNearestBlockElementAncestorOrThrow } from "@lexical/utils";
import { config } from "@/client/lib/config";
import type { RichTextMode } from "@/shared/field-schema";
import type { DataFormat, EntryFormat } from "@/shared/types";
import {
  isAttribute,
  isJsxElement,
  valueToAttribute,
  type JsxChild,
} from "@/shared/mdx-attributes";
import { descendants } from "@/shared/markdown-images";
import { chomp } from "@/shared/text-edits";
import { mdxToMarkdownExtensions } from "@/client/editor/mdx-printer";
import {
  $createComponentNode,
  $getComponent,
  $structuredChildren,
  ComponentBlockNode,
  ComponentInlineNode,
  ComponentLeafNode,
  definitionOf,
  type ComponentNode,
} from "@/client/editor/nodes/component-nodes";
import { $createImageNode, ImageNode } from "@/client/editor/nodes/image-node";
import { $createRawNode, RawNode } from "@/client/editor/nodes/raw-node";
import { structuredChildrenExtension, type Component } from "@/client/lib/component-tree";

export type BodyFormat = Exclude<EntryFormat, DataFormat>;

declare module "mdast" {
  interface HtmlData {
    /** Whether the HTML is a block rather than part of a line, which mdast leaves open. */
    block?: boolean;
  }

  interface BreakData {
    /** Whether the break is within marked text of the source, such as bold over several lines. */
    marked?: boolean;
  }
}

/**
 * MDX reads a paragraph that starts with `import ` or `export ` as code, so
 * its first letter is written as a character reference, which reads as text.
 */
const ESM_ESCAPES: Options = {
  unsafe: [
    { character: "i", atBreak: true, after: "mport " },
    { character: "e", atBreak: true, after: "xport " },
  ],
};

/** Whether an underscore marks emphasis next to a node. Some parsers read a symbol as a letter. */
const allowsUnderscore = (sibling: Nodes | undefined, edge: 0 | -1): boolean =>
  sibling?.type === "text"
    ? /[\s\p{P}]/u.test(sibling.value.at(edge) ?? "")
    : sibling?.type !== "delete";

/** The emphasis an underscore can mark, which is none next to a letter. */
const standalone = new WeakSet<Emphasis>();

const markStandalone = (tree: Root): void => {
  for (const node of descendants(tree)) {
    // Emphasis right in the root is a part serialized on its own, whose neighbors are unknown.
    if (!("children" in node) || node.type === "root") continue;

    for (const [index, child] of node.children.entries()) {
      if (child.type !== "emphasis") continue;

      const { [index - 1]: before, [index + 1]: after } = node.children;

      if (allowsUnderscore(before, -1) && allowsUnderscore(after, 0)) standalone.add(child);
    }
  }
};

/** The markers of an emphasis, the preferred one first. */
const markersOf = (node: Emphasis): [string, string] =>
  standalone.has(node) ? ["_", "*"] : ["*", "_"];

/** The characters escaped for a link or an image alone, which most brackets are not. */
const LINK_STARTS: ReadonlySet<string> = new Set(["[", "!"]);

/** What tells the content of a tree, without its offsets, which an expression has as well. */
export const treeContent = (tree: object): string =>
  JSON.stringify(tree, (key, value: unknown) =>
    key === "position" || key === "estree" ? undefined : value,
  );

const $sameMarkdown = (a: string, b: string): boolean => {
  try {
    return treeContent($parseMarkdown(a)) === treeContent($parseMarkdown(b));
  } catch {
    return false;
  }
};

/** Text as formatters write it, with brackets such as `[1]` escaped only where they would make a link. */
const TEXT: Options = {
  handlers: {
    root(node: Root, parent, state, info) {
      markStandalone(node);

      const { unsafe, bulletLastUsed } = state;
      const escaped = defaultHandlers.root(node, parent, state, info);

      // In place, since Lexical's own handlers hold on to the state.
      state.unsafe = unsafe.filter(({ character }) => !LINK_STARTS.has(character));
      state.bulletLastUsed = bulletLastUsed;

      const plain = defaultHandlers.root(node, parent, state, info);

      state.unsafe = unsafe;

      return plain === escaped || !$sameMarkdown(plain, escaped) ? escaped : plain;
    },
    emphasis: Object.assign(defaultHandlers.emphasis.bind(null), {
      peek: (node: Emphasis) => markersOf(node)[0],
      attention: (node: Emphasis) => ({
        construct: "emphasis" as const,
        markers: markersOf(node),
        sizes: [1],
      }),
    }),
  },
};

// ── Text blocks ─────────────────────────────────────────────────────

/** A line break of the source, which renders as a space. Every other one is a hard break. */
const softBreakState = createState("softBreak", { parse: booleanValue() });

// What @lexical/mdast keeps of a break written as one, under names it does not export.
const HARD_BREAK = "mdastHardLineBreak";
const PARAGRAPH_BREAK = "mdastParagraphBreak";

/** Writes a line break made in the editor as the hard break it looks like. */
export function $hardenBreak(node: LineBreakNode): void {
  const json = node.exportJSON();
  const state = json[NODE_STATE_KEY] ?? {};

  if ($getState(node, softBreakState) || HARD_BREAK in state || PARAGRAPH_BREAK in state) return;

  node.updateFromJSON({ ...json, [NODE_STATE_KEY]: { ...state, [HARD_BREAK]: "\\" } });
}

function $importText(_: Text, ctx: MdastImportContext): LexicalNode[] {
  const nodes = ctx.next();

  for (const node of nodes) if ($isLineBreakNode(node)) $setState(node, softBreakState, true);

  return nodes;
}

/** A line break within marked text of the source, since only text has a format in Lexical. */
const markedState = createState("marked", { parse: booleanValue() });

function $importMark(_: Strong | Emphasis | Delete, ctx: MdastImportContext): LexicalNode[] {
  const nodes = ctx.next();

  for (const node of nodes) if ($isLineBreakNode(node)) $setState(node, markedState, true);

  return nodes;
}

const $exportLineBreak = (node: LineBreakNode, ctx: MdastExportContext): Nodes[] =>
  ctx
    .next()
    .map((item) =>
      item.type === "break" && $getState(node, markedState)
        ? { ...item, data: { ...item.data, marked: true } }
        : item,
    );

/** Code has its line endings as spaces, which Lexical would take for line breaks. */
function joinCodeLines(tree: Root): void {
  for (const node of descendants(tree))
    if (node.type === "inlineCode") node.value = node.value.replace(/\r\n?|\n/g, " ");
}

function trimEdge(children: PhrasingContent[], edge: 0 | -1): PhrasingContent[] {
  const child = children.at(edge);
  const rest = edge === 0 ? children.slice(1) : children.slice(0, -1);

  if (child?.type === "break") return trimEdge(rest, edge);

  if (child?.type !== "text") return children;

  const value = child.value.replace(edge === 0 ? /^[ \t\n]+/ : /[ \t\n]+$/, "");

  if (value === "") return trimEdge(rest, edge);

  return edge === 0 ? [{ ...child, value }, ...rest] : [...rest, { ...child, value }];
}

// Markdown ignores the spaces and breaks at the edges of a block, and would
// write them as `&#x20;`, such as those a line split at a space leaves.
const trimEdges = (children: PhrasingContent[]) => trimEdge(trimEdge(children, 0), -1);

const isMark = (node: PhrasingContent | undefined): node is Strong | Emphasis | Delete =>
  node?.type === "strong" || node?.type === "emphasis" || node?.type === "delete";

/** Joins the marks around a line break that the source has within one. */
function joinMarks(children: PhrasingContent[]): PhrasingContent[] {
  const joined: PhrasingContent[] = [];

  for (const node of children) {
    const [before, gap] = joined.slice(-2);

    if (
      gap?.type === "break" &&
      gap.data?.marked &&
      isMark(before) &&
      isMark(node) &&
      node.type === before.type
    ) {
      const inner = joinMarks([...before.children, gap, ...node.children]);

      joined.splice(-2, 2, { ...before, children: inner });
    } else {
      joined.push(node);
    }
  }

  return joined;
}

// A mark neither starts nor ends with a space in Markdown, so the spaces at its edges go next to it.
function hoistSpaces(node: PhrasingContent): PhrasingContent[] {
  if (!isMark(node)) return [node];

  const children = node.children.flatMap(hoistSpaces);
  const [first, last] = [children[0], children.at(-1)];
  const before = first?.type === "text" ? /^[ \t\n]*/.exec(first.value)?.[0] : "";
  const after = last?.type === "text" ? /[ \t\n]*$/.exec(last.value)?.[0] : "";
  const inner = trimEdges(children);
  const space = (value?: string): PhrasingContent[] => (value ? [{ type: "text", value }] : []);

  // Nothing but spaces is the same from either edge.
  if (inner.length === 0) return children;

  return [...space(before), { ...node, children: inner }, ...space(after)];
}

// What the editor writes as the text of a block, as Markdown has it.
const tidy = <T extends Nodes>(node: T): T =>
  node.type === "paragraph" || node.type === "heading"
    ? { ...node, children: trimEdges(joinMarks(node.children).flatMap(hoistSpaces)) }
    : node;

/** Marks a text that starts with the slash of the insert menu which nobody typed, so it is no content. */
export const menuSlashState = createState("menuSlash", { parse: booleanValue() });

function $withoutMenuSlash(paragraph: ParagraphNode, node: Nodes): Nodes {
  const [first, ...rest] = node.type === "paragraph" ? node.children : [];
  const source = paragraph.getFirstChild();

  return node.type === "paragraph" &&
    first?.type === "text" &&
    first.value.startsWith("/") &&
    source !== null &&
    $getState(source, menuSlashState)
    ? { ...node, children: [{ ...first, value: first.value.slice(1) }, ...rest] }
    : node;
}

// Blank lines only separate blocks, so an empty paragraph has no Markdown.
const $exportParagraph = (paragraph: ParagraphNode, ctx: MdastExportContext) =>
  ctx
    .next()
    .map((node) => tidy($withoutMenuSlash(paragraph, node)))
    .filter((node) => node.type !== "paragraph" || node.children.length > 0);

const $exportHeading = (_: HeadingNode, ctx: MdastExportContext) => ctx.next().map(tidy);

// ── Lists ───────────────────────────────────────────────────────────

/** Whether a list has blank lines within, which renders its items as paragraphs. */
const looseState = createState("loose", { parse: booleanValue() });

// A nested list follows the text of its item, so anything else has no place in the editor.
const hasVisualItems = (list: List): boolean =>
  list.children.every(({ children }) => {
    const first = children.findIndex((child) => child.type === "list");

    return (
      first < 0 || (first > 0 && children.findLastIndex((child) => child.type !== "list") < first)
    );
  });

/** Whether the editor can keep the order of the content inside each list item. */
export const hasUnsupportedLists = (tree: Root | List): boolean =>
  descendants(tree).some((node) => node.type === "list" && !hasVisualItems(node));

// An empty paragraph keeps distinct lists from merging in Lexical.
function separateLists(tree: Root): void {
  for (const node of descendants(tree)) {
    if (node.type !== "root" && node.type !== "blockquote" && node.type !== "mdxJsxFlowElement")
      continue;

    const children: RootContent[] = node.children;

    node.children = children.flatMap<RootContent>((child, index) => {
      const before = children[index - 1];
      const start = child.position?.start;

      return start &&
        child.type === "list" &&
        before?.type === "list" &&
        child.ordered === before.ordered
        ? [{ type: "paragraph", children: [], position: { start, end: start } }, child]
        : child;
    });
  }
}

function $importList(node: List, ctx: MdastImportContext): LexicalNode[] {
  const loose = node.spread || node.children.some((item) => item.spread);

  return ctx.next().map((list) => $setState(list, looseState, loose));
}

// The nested lists are written along with the outer one, in the same order.
function $exportList(node: ListNode, ctx: MdastExportContext): Nodes[] {
  const exported = ctx.next();
  const lists = $dfs(node)
    .values()
    .filter((item) => $isListNode(item.node) && ctx.isIncluded(item.node));

  for (const list of exported.values().flatMap(descendants)) {
    if (list.type !== "list") continue;

    const source = lists.next().value;
    const spread = source !== undefined && $getState(source.node, looseState);

    list.spread = spread;

    for (const item of list.children) {
      item.spread = spread;
      item.children = item.children.map(tidy);
    }
  }

  return exported;
}

// ── Raw content and images ──────────────────────────────────────────

const write = (node: Nodes): string =>
  chomp(
    toMarkdown(node, {
      extensions: $getExtensionOutput(MdastExtension).registry.toMarkdownExtensions,
    }),
  );

const $raw = (node: Nodes) =>
  $createRawNode(write(node), node.type === "mdxjsEsm" ? "module" : "block");

const $inlineRaw = (node: Nodes) => $createRawNode(write(node), "inline");

const BULLETS = ["-", "*", "+"] as const;

/** The list a raw block holds, which is written as one to stay apart from a list next to it. */
const listState = createState("list", { parse: (): List | undefined => undefined });

function $importBodyList(node: List, ctx: MdastImportContext): LexicalNode[] {
  if (!hasUnsupportedLists(node)) return ctx.next();

  // Under the name @lexical/mdast has for the marker of a list.
  const marker = ctx.source.charAt(node.position?.start.offset ?? 0);
  const mdastBullet = BULLETS.find((item) => item === marker);
  const list: List = { ...node, data: { ...node.data, mdastBullet } };

  return [$setState($raw(list), listState, list)];
}

const INLINE_ATOMS: ReadonlySet<Nodes["type"]> = new Set([
  "image",
  "imageReference",
  "html",
  "footnoteReference",
  "mdxJsxTextElement",
  "mdxTextExpression",
]);

// Lexical's Markdown marks attach to text, so a marked region containing an atom keeps its source.
const $importMarked = (node: Strong | Emphasis | Delete, ctx: MdastImportContext) =>
  descendants(node).some(({ type }) => INLINE_ATOMS.has(type)) ? [$inlineRaw(node)] : ctx.next();

const $importHtml = (node: Html) =>
  $createRawNode(node.value, node.data?.block ? "block" : "inline");

const BLOCK_PARENTS: ReadonlySet<Nodes["type"]> = new Set(["root", "blockquote", "listItem"]);

function markHtmlBlocks(node: Nodes): void {
  if (!("children" in node)) return;

  for (const child of node.children) {
    if (child.type === "html") child.data = { block: BLOCK_PARENTS.has(node.type) };

    markHtmlBlocks(child);
  }
}

const $importImage = ({ url, alt, title }: Image) =>
  $createImageNode({ src: url, alt: alt ?? "", title: title ?? "" });

function $importImageReference(node: ImageReference, ctx: MdastImportContext): LexicalNode {
  const definition = ctx.getDefinition(node.identifier);

  return definition
    ? $importImage({ type: "image", ...definition, alt: node.alt })
    : $inlineRaw(node);
}

function $exportImage(node: ImageNode): Image {
  const { src, alt, title } = node.getImage();

  return { type: "image", url: src, alt, title: title || null };
}

// To-markdown writes HTML as it is, so it stands for any raw source.
const $exportRaw = (node: RawNode): Html | List =>
  $getState(node, listState) ?? { type: "html", value: node.getSource() };

// ── Components ──────────────────────────────────────────────────────

/** Whether a component is written on the line of its text, see `MdxJsxFlowElementData`. */
const tightState = createState("tight", { parse: booleanValue() });

function $importComponent(node: JsxChild, ctx: MdastImportContext): LexicalNode {
  const def = definitionOf(node);
  const inline = node.type === "mdxJsxTextElement";
  const component = $createComponentNode(node, { inline, withContent: node.children.length > 0 });

  if (component instanceof ComponentLeafNode) {
    // MDX reads an inline component on a line of its own as a block.
    return !inline && def?.kind === "text"
      ? $createParagraphNode().append($createComponentNode(node, { inline: true }))
      : component;
  }

  if (node.type === "mdxJsxFlowElement") $setState(component, tightState, !!node.data?.tight);

  const allowed = $structuredChildren(component);
  const fits = (child: RootContent) =>
    inline ||
    !allowed ||
    (isJsxElement(child) && child.name !== null && Object.hasOwn(allowed, child.name));

  return component.append(
    ...node.children.flatMap((child) => (fits(child) ? ctx.importNode(child) : $raw(child))),
  );
}

// A part of a component's content is copied without the component around it.
const $isPartial = (node: LexicalNode, { selection }: MdastExportContext) =>
  selection !== null && !node.isSelected(selection);

// A heading is one line, where a quoted string cannot have several.
function $componentInText(node: ComponentNode): Component {
  const { name, attributes } = $getComponent(node);

  return {
    name,
    attributes: $isHeadingNode($getNearestBlockElementAncestorOrThrow(node))
      ? attributes.map((attr) =>
          isAttribute(attr) && typeof attr.value === "string"
            ? valueToAttribute(attr.name, attr.value)
            : attr,
        )
      : attributes,
  };
}

const $exportBlock = (node: ComponentBlockNode, ctx: MdastExportContext): Nodes[] => {
  const children = ctx.exportChildren(node) as MdxJsxFlowElement["children"];

  if ($isPartial(node, ctx)) return children;

  const component = $getComponent(node);
  const [line, ...rest] = children;

  return $getState(node, tightState) && line?.type === "paragraph" && rest.length === 0
    ? [
        {
          type: "paragraph",
          children: [{ type: "mdxJsxTextElement", ...component, children: line.children }],
        },
      ]
    : [{ type: "mdxJsxFlowElement", ...component, children }];
};

const $exportInline = (node: ComponentInlineNode, ctx: MdastExportContext): Nodes[] => {
  const children = ctx.exportInline(node);

  return $isPartial(node, ctx)
    ? children
    : [{ type: "mdxJsxTextElement", ...$componentInText(node), children }];
};

const $exportLeaf = (node: ComponentLeafNode): JsxChild => ({
  ...(node.isInline()
    ? { type: "mdxJsxTextElement", ...$componentInText(node) }
    : { type: "mdxJsxFlowElement", ...$getComponent(node) }),
  children: [],
});

// ── Extensions ──────────────────────────────────────────────────────

/** How text is read and written, in a body and in a field. */
const TextMarkdownExtension = defineExtension({
  name: "cms/markdown-text",
  dependencies: [
    configExtension(MdastExtension, {
      // As Astro reads it, and the fields' own parser.
      importPunctuation: "strict-commonmark",
      toMarkdownExtensions: [{ bullet: "-", strong: "*" }, TEXT],
      mdastExtensions: [{ transforms: [joinCodeLines] }],
      importRules: [
        { type: "text", $import: $importText },
        { type: "strong", $import: $importMark },
        { type: "emphasis", $import: $importMark },
        { type: "delete", $import: $importMark },
      ],
      exportRules: [
        { type: ParagraphNode, $export: $exportParagraph },
        { type: LineBreakNode, $export: $exportLineBreak },
      ],
    }),
  ],
});

const BlockMarkdownExtension = defineExtension({
  name: "cms/markdown-blocks",
  dependencies: [
    TextMarkdownExtension,
    MdastHeadingExtension,
    MdastQuoteContainerExtension,
    // A quote typed or pasted is the same as one read.
    QuoteContainerReplacementExtension,
    MdastListExtension,
    configExtension(ListExtension, { hasStrictIndent: true }),
    configExtension(MdastExtension, {
      mdastExtensions: [{ transforms: [separateLists] }],
      importRules: [{ type: "list", $import: $importList }],
      exportRules: [
        { type: HeadingNode, $export: $exportHeading },
        { type: ListNode, $export: $exportList },
      ],
    }),
  ],
});

/** A rich-text field of one line, or of blocks, with links. */
export const FieldMarkdownExtensions: Record<RichTextMode, AnyLexicalExtension[]> = {
  inline: [TextMarkdownExtension, MdastLinkExtension],
  block: [BlockMarkdownExtension, MdastLinkExtension],
};

const BodyMarkdownExtension = defineExtension({
  name: "cms/markdown-body",
  nodes: [ImageNode, RawNode],
  dependencies: [
    MdastCommonMarkExtension,
    MdastGfmExtension,
    BlockMarkdownExtension,
    configExtension(MdastExtension, {
      micromarkExtensions: [gfmFootnote()],
      mdastExtensions: [gfmFootnoteFromMarkdown(), { transforms: [markHtmlBlocks] }],
      // A new divider reads like the common one, one read keeps its own.
      toMarkdownExtensions: [gfmFootnoteToMarkdown(), { rule: "-" }],
      importRules: [
        { type: "list", $import: $importBodyList },
        { type: "strong", $import: $importMarked },
        { type: "emphasis", $import: $importMarked },
        { type: "delete", $import: $importMarked },
        { type: "html", $import: $importHtml },
        { type: "image", $import: $importImage },
        { type: "imageReference", $import: $importImageReference },
        { type: "definition", $import: $raw },
        { type: "footnoteDefinition", $import: $raw },
        { type: "footnoteReference", $import: $inlineRaw },
      ],
      exportRules: [
        { type: ImageNode, $export: $exportImage },
        { type: RawNode, $export: $exportRaw },
      ],
    }),
  ],
});

const MDX_SYNTAX = mdxjs();

const MdxMarkdownExtension = defineExtension({
  name: "cms/markdown-mdx",
  nodes: [ComponentBlockNode, ComponentInlineNode, ComponentLeafNode],
  dependencies: [
    BodyMarkdownExtension,
    configExtension(MdastExtension, {
      micromarkExtensions: [MDX_SYNTAX],
      mdastExtensions: [...mdxFromMarkdown(), structuredChildrenExtension(config.components)],
      toMarkdownExtensions: [...mdxToMarkdownExtensions, ESM_ESCAPES],
      importRules: [
        { type: "mdxJsxFlowElement", $import: $importComponent },
        { type: "mdxJsxTextElement", $import: $importComponent },
        { type: "mdxFlowExpression", $import: $raw },
        { type: "mdxTextExpression", $import: $inlineRaw },
        { type: "mdxjsEsm", $import: $raw },
      ],
      exportRules: [
        { type: ComponentBlockNode, $export: $exportBlock },
        { type: ComponentInlineNode, $export: $exportInline },
        { type: ComponentLeafNode, $export: $exportLeaf },
      ],
    }),
  ],
  // The shortcuts read a line with the registry while it is typed, where MDX throws at a lone "<".
  build(_editor, _config, state) {
    const { output } = state.getDependency(MdastExtension);
    const { registry } = output;
    const micromarkExtensions = registry.micromarkExtensions.filter(
      (syntax) => syntax !== MDX_SYNTAX,
    );

    Object.assign(output, { registry: { ...registry, micromarkExtensions } });
  },
});

/** A body, where only MDX has components, so `<3` is text in Markdown. */
export const BodyMarkdownExtensions: Record<BodyFormat, AnyLexicalExtension> = {
  md: BodyMarkdownExtension,
  mdoc: BodyMarkdownExtension,
  mdx: MdxMarkdownExtension,
};

// ── Reading and writing ─────────────────────────────────────────────

/** Parses Markdown with the grammar of the editor, and throws where it has no reading. */
export function $parseMarkdown(text: string): Root {
  const { micromarkExtensions, mdastExtensions } = $getExtensionOutput(MdastExtension).registry;
  const syntax = $getEditor().hasNodes([ComponentBlockNode]) ? [MDX_SYNTAX] : [];

  return fromMarkdown(text, { extensions: [...micromarkExtensions, ...syntax], mdastExtensions });
}

export const $importNodes = (children: RootContent[]): LexicalNode[] =>
  $getExtensionOutput(MdastExtension).$generateNodesFromMdast({ type: "root", children });

/** A selection of nodes with all they contain, which is what copying them takes. */
export function $selectionOf(nodes: LexicalNode[]): NodeSelection {
  const selection = $createNodeSelection();

  for (const node of nodes) for (const { node: part } of $dfs(node)) selection.add(part.getKey());

  return selection;
}

export const $exportNodes = (nodes: LexicalNode[]): string =>
  $getExtensionOutput(MdastExtension).$convertSelectionToMarkdownString($selectionOf(nodes));
