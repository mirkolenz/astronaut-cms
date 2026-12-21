/**
 * Content moving in and out of the body as MDX. It is read with the editor's own
 * grammar, so a copy reads back exactly as the file would.
 */
import i18n from "i18next";
import type { Blockquote, RootContent } from "mdast";
import type { MdxJsxFlowElement } from "mdast-util-mdx";
import {
  $generateNodesFromSerializedNodes,
  $getClipboardDataFromSelection,
  $getHtmlContent,
  $getLexicalContent,
  GetClipboardDataExtension,
  copyToClipboard,
  type BaseSerializedNode,
  type ExportMimeTypeFunction,
} from "@lexical/clipboard";
import { DOMImportExtension, defineImportRule, sel } from "@lexical/html";
import { $handleListInsertParagraph } from "@lexical/list";
import { $isHeadingNode } from "@lexical/rich-text";
import {
  $findMatchingParent,
  $getEditor,
  $getRoot,
  $getSelection,
  $insertNodes,
  $isElementNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  COMMAND_PRIORITY_HIGH,
  PASTE_COMMAND,
  SELECTION_INSERT_CLIPBOARD_NODES_COMMAND,
  configExtension,
  defineExtension,
  getRegisteredNode,
  mergeRegister,
  type BaseSelection,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import { components } from "virtual:astronaut-cms/user-config";
import type { ClientComponentDef } from "@/internal/user-config";
import { findComponent } from "@/shared/component-lookup";
import { isAllowedLink } from "@/shared/links";
import { isJsxElement } from "@/shared/mdx-attributes";
import { $isBlock } from "@/client/editor/blocks";
import { $exportNodes, $importNodes, $parseMarkdown, $selectionOf } from "@/client/editor/markdown";
import {
  $getComponent,
  $isComponentNode,
  $structuredChildren,
  definitionOf,
  type ComponentBlockNode,
} from "@/client/editor/nodes/component-nodes";
import { $createImageNode } from "@/client/editor/nodes/image-node";
import {
  $allowedComponents,
  $blockAround,
  $insertBlocks,
  $isWithinLine,
  $movableAround,
  $selectNew,
  $startLine,
} from "@/client/editor/placement";
import { misplacedComponents, structuredBlocks, type Component } from "@/client/lib/component-tree";
import { toastError } from "@/client/components/toast";

function $parse(text: string): RootContent[] | undefined {
  try {
    // The site maps components by name, so pasted imports are unnecessary.
    return $parseMarkdown(text).children.filter((node) => node.type !== "mdxjsEsm");
  } catch {
    return undefined;
  }
}

// Whether no component is misplaced, or the user learns which ones are.
function isAccepted(misplaced: string[]): boolean {
  if (misplaced.length === 0) return true;

  const names = new Set(misplaced.map((name) => findComponent(name, components)?.label ?? name));

  toastError(i18n.t(($) => $.editors.pasteMisplaced, { names: [...names].join(", ") }));

  return false;
}

/** Whether components go where the `allowed` ones do, or the user learns which do not. */
const isPlaced = (content: RootContent[], allowed: Record<string, ClientComponentDef>): boolean =>
  isAccepted(misplacedComponents(content, allowed, components));

// Whole blocks stay blocks of their own, after the one with the caret or the one selected.
function $insertWhole(blocks: LexicalNode[]): void {
  const $target = () => {
    const place = $getSelection()?.getNodes()[0];

    return place && (blocks.every($isComponentNode) ? $movableAround(place) : $blockAround(place));
  };
  const container = $target()?.getParent() ?? $getRoot();

  if (!isPlaced(blocks.map($componentsIn), $allowedComponents(container))) return;

  const selection = $getSelection();

  if ($isRangeSelection(selection)) selection.removeText();

  // An empty item becomes a line for the blocks.
  while ($handleListInsertParagraph()) continue;

  $insertBlocks(blocks, $target());

  const last = blocks.at(-1);

  if (last) $selectNew(last);
}

function $insertPasted(content: RootContent[]): void {
  const selection = $getSelection();
  const place = selection?.getNodes()[0];

  if (!place) return;

  if ($isNodeSelection(selection)) {
    $insertWhole($importNodes(content));

    return;
  }

  if (!isPlaced(content, $allowedComponents(place))) return;

  const nodes = $importNodes(content);

  if ($isWithinLine(place) && !(nodes.length === 1 && $isParagraphNode(nodes[0])))
    toastError(i18n.t(($) => $.editors.pasteUnfit));
  else $insertNodes(nodes);
}

/** Pastes MDX as the last children of a component that consists of components, and returns them. */
export function $pasteChildren(parent: ComponentBlockNode, text: string): LexicalNode[] {
  const allowed = $structuredChildren(parent) ?? {};
  const content = $parse(text);

  if (!content) toastError(i18n.t(($) => $.editors.pasteInvalid));
  if (!content || !isPlaced(content, allowed)) return [];

  const children = structuredBlocks(content, allowed);

  if (!children.every(isJsxElement)) {
    toastError(i18n.t(($) => $.editors.pasteUnfit));

    return [];
  }

  const nodes = $importNodes(children);

  parent.append(...nodes);

  return nodes;
}

/** Copies blocks with all they contain, and tells whether the browser let it. */
export function copyNodes(editor: LexicalEditor, $nodes: () => LexicalNode[]): Promise<boolean> {
  const data = editor.read("latest", () => $getClipboardDataFromSelection($selectionOf($nodes())));
  const focused = document.activeElement;
  // With no event to fill, it selects in the editor for one, which takes the focus at once.
  const copied = copyToClipboard(editor, null, data);

  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });

  return copied;
}

const LEXICAL_TYPE = "application/x-lexical-editor";
// Blocks copied as a whole, which Lexical would merge into the text they are pasted in.
export const BLOCKS_TYPE = "application/x-astronaut-blocks";

interface SerializedBlock extends BaseSerializedNode {
  children?: SerializedBlock[];
  component?: Component;
}

// The components an editor has no nodes for, as that of Markdown.
const $unknownComponents = ({ type, component, children = [] }: SerializedBlock): string[] =>
  getRegisteredNode($getEditor(), type)
    ? children.flatMap($unknownComponents)
    : [component?.name ?? type];

function parseBlocks(json: string): SerializedBlock[] | undefined {
  try {
    const { nodes } = JSON.parse(json);

    return Array.isArray(nodes) ? nodes : undefined;
  } catch {
    return undefined;
  }
}

function $pasteBlocks(json: string): boolean {
  const place = $getSelection()?.getNodes()[0];
  const nodes = json ? parseBlocks(json) : undefined;

  if (!nodes || !place || $isWithinLine(place)) return false;

  if (isAccepted(nodes.flatMap($unknownComponents)))
    $insertWhole($generateNodesFromSerializedNodes(nodes));

  return true;
}

// Leaves ordinary paste, including formatted text and files, to Lexical.
function $handlePaste(event: ClipboardEvent | InputEvent | KeyboardEvent): boolean {
  const data = "clipboardData" in event ? event.clipboardData : null;

  if ($pasteBlocks(data?.getData(BLOCKS_TYPE) ?? "")) {
    event.preventDefault();

    return true;
  }

  const text = data?.getData("text/plain").trimStart();
  const hasNodes = Boolean(data?.getData(LEXICAL_TYPE));
  const parsed = !hasNodes && text?.startsWith("<") ? $parse(text) : undefined;
  const line = parsed?.[0];
  const first = line?.type === "paragraph" ? line.children[0] : line;

  if (!parsed || !first || !isJsxElement(first) || !findComponent(first.name ?? "", components)) {
    // What is pasted on a block selected as a whole goes after it, rather than in its place,
    // but files go to whatever takes them, which may fail.
    if (data?.types.some((type) => type.startsWith("text/"))) $startLine();

    return false;
  }

  event.preventDefault();
  $insertPasted(parsed);

  return true;
}

// The components in a node as they are nested, which is all their place depends on.
function $componentsIn(node: LexicalNode): Blockquote | MdxJsxFlowElement {
  const children = $isElementNode(node) ? node.getChildren().map($componentsIn) : [];

  return $isComponentNode(node)
    ? { type: "mdxJsxFlowElement", ...$getComponent(node), children }
    : { type: "blockquote", children };
}

// Content copied in the editor comes without the component around it, and so may not go everywhere.
const $refuseMisplaced = ({
  nodes,
  selection,
}: {
  nodes: LexicalNode[];
  selection: BaseSelection;
}) => {
  const place = selection.getNodes()[0];

  return place !== undefined && !isPlaced(nodes.map($componentsIn), $allowedComponents(place));
};

// A block selected as a whole is copied with all it contains, and as MDX where only text goes.
const $ofNodes =
  ($copy: (nodes: LexicalNode[]) => string | null): ExportMimeTypeFunction =>
  (selection, next) =>
    $isNodeSelection(selection) ? $copy(selection.getNodes()) : next();

// Part of a line is text, which takes the block it goes into. Only a heading would come along with it.
function $isPartOfHeading(selection: BaseSelection | null): boolean {
  if (!$isRangeSelection(selection)) return false;

  const heading = $findMatchingParent(selection.anchor.getNode(), $isHeadingNode);
  const end = $findMatchingParent(selection.focus.getNode(), $isHeadingNode);

  return (
    heading !== null && heading.is(end) && heading.getTextContent() !== selection.getTextContent()
  );
}

const $ofText =
  (contentOf: (data: string) => string): ExportMimeTypeFunction =>
  (selection, next) => {
    const data = next();

    return data && $isPartOfHeading(selection) ? contentOf(data) : data;
  };

function contentOfHtml(html: string): string {
  const template = document.createElement("template");

  template.innerHTML = html;

  return template.content.firstElementChild?.innerHTML ?? html;
}

function contentOfNodes(json: string): string {
  const data: { nodes: SerializedBlock[] } = JSON.parse(json);

  return JSON.stringify({ ...data, nodes: data.nodes.flatMap(({ children = [] }) => children) });
}

const $importImage = defineImportRule({
  name: "cms/image",
  match: sel.tag("img"),
  $import: (_, element) => {
    // As it is written, where the property is resolved.
    const src = element.getAttribute("src") ?? "";
    const { alt, title } = element;

    return isAllowedLink(src) ? [$createImageNode({ src, alt, title })] : [];
  },
});

export const ClipboardExtension = defineExtension({
  name: "cms/clipboard",
  dependencies: [
    configExtension(DOMImportExtension, { rules: [$importImage] }),
    configExtension(GetClipboardDataExtension, {
      $exportMimeType: {
        "text/plain": [$ofNodes($exportNodes)],
        "text/html": [
          $ofText(contentOfHtml),
          $ofNodes((nodes) => $getHtmlContent($getEditor(), $selectionOf(nodes))),
        ],
        // A component goes as MDX alone, so it is checked where it is pasted.
        [LEXICAL_TYPE]: [
          $ofText(contentOfNodes),
          $ofNodes((nodes) =>
            nodes.some((node) => $isComponentNode(node) && definitionOf($getComponent(node)))
              ? null
              : $getLexicalContent($getEditor(), $selectionOf(nodes)),
          ),
        ],
        [BLOCKS_TYPE]: [
          $ofNodes(([node]) =>
            node && $isBlock(node) ? $getLexicalContent($getEditor(), $selectionOf([node])) : null,
          ),
        ],
      },
    }),
  ],
  register: (editor) =>
    mergeRegister(
      editor.registerCommand(PASTE_COMMAND, $handlePaste, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(
        SELECTION_INSERT_CLIPBOARD_NODES_COMMAND,
        $refuseMisplaced,
        COMMAND_PRIORITY_HIGH,
      ),
    ),
});
