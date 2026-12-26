import { $isQuoteNode } from "@lexical/rich-text";
import { $isTableCellNode, $isTableNode } from "@lexical/table";
import {
  $createParagraphNode,
  $findMatchingParent,
  $getEditor,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isRootNode,
  type BaseSelection,
  type ElementNode,
  type LexicalNode,
} from "lexical";
import { config } from "@/client/lib/config";
import type { ClientComponentDef } from "@/internal/user-config";
import { childComponents } from "@/shared/component-lookup";
import { $isEmptyLine, $selectNode } from "@/client/editor/blocks";
import {
  $getComponent,
  $isComponentNode,
  $structuredChildren,
  ComponentBlockNode,
  ComponentInlineNode,
  definitionOf,
} from "@/client/editor/nodes/component-nodes";
import { $isImageNode } from "@/client/editor/nodes/image-node";
import { $isModuleCode } from "@/client/editor/nodes/raw-node";

export const $takesBlocks = (node: LexicalNode | null): node is ElementNode =>
  $isRootNode(node) ||
  $isQuoteNode(node) ||
  (node instanceof ComponentBlockNode && !$structuredChildren(node));

/** The block around a node that others may go next to, such as the list of an item. */
export const $blockAround = (node: LexicalNode): LexicalNode | null =>
  $findMatchingParent(node, (block) => $takesBlocks(block.getParent()));

/** Whether a node consists of blocks, be it of any or of the components it takes. */
export const $isContainer = (node: LexicalNode | null): node is ElementNode =>
  $takesBlocks(node) || $structuredChildren(node) !== undefined;

/**
 * The block a node moves as, which for what is alone on a line is that line.
 * There is none for a part of a text, a list or a table.
 */
export function $movableOf(node: LexicalNode): LexicalNode | undefined {
  const parent = node.getParent();
  const isAlone = node.isInline() && $isParagraphNode(parent) && parent.getChildrenSize() === 1;
  const block = isAlone ? parent : node;

  return !block.isInline() && $isContainer(block.getParent()) ? block : undefined;
}

/** The innermost block around a node that moves, such as the table of a cell. */
export const $movableAround = (node: LexicalNode): LexicalNode | null =>
  $findMatchingParent(node, (around) => around.is($movableOf(around)));

/** Whether a node is within a line of text alone, a table's cell or an inline component. */
export const $isWithinLine = (node: LexicalNode): boolean =>
  $findMatchingParent(
    node,
    (parent) => $isTableCellNode(parent) || parent instanceof ComponentInlineNode,
  ) !== null;

/**
 * The components that may go into `parent`, by the nearest component around
 * the place that has a definition. Within a line those are inline ones.
 */
export function $allowedComponents(parent: LexicalNode): Record<string, ClientComponentDef> {
  if (!$getEditor().hasNodes([ComponentBlockNode])) return {};

  const def = [parent, ...parent.getParents()]
    .filter($isComponentNode)
    .map((node) => definitionOf($getComponent(node)))
    .find((definition) => definition !== undefined);
  const { components } = config;
  const allowed = def ? childComponents(def, components) : components;

  return $isWithinLine(parent)
    ? Object.fromEntries(Object.entries(allowed).filter(([, { kind }]) => kind === "text"))
    : allowed;
}

/** Puts blocks after another, in its place if that is an empty line, or at the end without one. */
export function $insertBlocks(blocks: LexicalNode[], target: LexicalNode | null | undefined): void {
  if (!target) $getRoot().append(...blocks);

  for (const block of blocks.toReversed()) target?.insertAfter(block);

  if ($isEmptyLine(target)) target.remove();
}

// The line of an image alone on it that the caret is beside.
function $imageLine(selection: BaseSelection | null): LexicalNode | undefined {
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return undefined;

  const line = selection.anchor.getNode();
  const image = $isParagraphNode(line) ? line.getFirstChild() : null;

  return $isImageNode(image) ? $movableOf(image) : undefined;
}

/**
 * Starts a line where there is no room for text, and tells whether it did: after
 * what is selected as a whole, and on the caret's side of an image alone on its line.
 */
export function $startLine(): boolean {
  const selection = $getSelection();
  const [node] = $isNodeSelection(selection) ? selection.getNodes() : [];
  const block = node ? $blockAround(node) : $imageLine(selection);

  if (!block) return false;

  const line = $createParagraphNode();

  if ($isRangeSelection(selection) && selection.anchor.offset === 0) block.insertBefore(line);
  else block.insertAfter(line);

  line.selectStart();

  return true;
}

/** Gives a new block the caret where it has text, and selects it as a whole otherwise. */
export function $selectNew(node: LexicalNode): void {
  if ($takesBlocks(node) && node.isEmpty()) node.append($createParagraphNode()).selectEnd();
  else if ($isTableNode(node)) node.getFirstDescendant()?.selectStart();
  else if ($isElementNode(node) && !$isComponentNode(node)) node.selectEnd();
  else $selectNode(node);
}

/** Where a block goes by another, `inside` being after all that is in it. */
export type Place = "before" | "after" | "inside";

/** Whether a block may move to a place, where a component has to be one of those allowed. */
export function $canMoveTo(from: LexicalNode, to: LexicalNode, place: Place): boolean {
  const [node, target] = [$movableOf(from), $movableOf(to)];
  const container = place === "inside" ? target : target?.getParent();

  if (!node || !target || !container || node.is(target) || node.isParentOf(target)) return false;
  if (!$isContainer(container)) return false;
  // MDX reads an import or an export as text anywhere but at the top.
  if ($isModuleCode(node)) return $isRootNode(container);

  const component = $isComponentNode(node) ? $getComponent(node) : undefined;

  return component?.name && definitionOf(component)
    ? Object.hasOwn($allowedComponents(container), component.name)
    : $takesBlocks(container);
}
