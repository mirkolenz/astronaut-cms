import { $isCodeNode } from "@lexical/code-core";
import { $isTableNode } from "@lexical/table";
import {
  $createNodeSelection,
  $createParagraphNode,
  $createTextNode,
  $isDecoratorNode,
  $isElementNode,
  $isParagraphNode,
  $setSelection,
  type ElementNode,
  type LexicalNode,
  type ParagraphNode,
} from "lexical";
import { $isComponentNode } from "@/client/editor/nodes/component-nodes";

export const $isEmptyLine = (node: LexicalNode | null | undefined): node is ParagraphNode =>
  $isParagraphNode(node) && node.isEmpty();

export const $isBlock = (node: LexicalNode): boolean =>
  ($isElementNode(node) || $isDecoratorNode(node)) && !node.isInline();

/** Whether a node is something else than text, though it may hold some. */
export const $isObject = (node: LexicalNode | null): node is LexicalNode =>
  $isDecoratorNode(node) || $isComponentNode(node) || $isTableNode(node) || $isCodeNode(node);

/** Selects a node as a whole. */
export function $selectNode(node: LexicalNode): void {
  const selection = $createNodeSelection();

  selection.add(node.getKey());
  $setSelection(selection);
}

/** The lines of text in a block, such as those of a list by item, without any block that has none. */
export function $textLines(block: ElementNode): LexicalNode[][] {
  if ($isCodeNode(block))
    return block
      .getTextContent()
      .split("\n")
      .map((line) => (line ? [$createTextNode(line)] : []));

  const children = block.getChildren();

  if (!children.some($isBlock)) return [children];

  const lines: LexicalNode[][] = [];
  let line: LexicalNode[] | undefined;

  for (const child of children) {
    if ($isBlock(child)) {
      line = undefined;

      if ($isElementNode(child)) lines.push(...$textLines(child));
    } else if (line) {
      line.push(child);
    } else {
      lines.push((line = [child]));
    }
  }

  return lines;
}

/** Puts all the text of an element into one paragraph, its lines set apart by `$separator`. */
export function $mergeLines(element: ElementNode, $separator: () => LexicalNode): void {
  if (element.getChildrenSize() === 1 && $isParagraphNode(element.getFirstChild())) return;

  const content = $textLines(element)
    .filter((line) => line.length > 0)
    .flatMap((line, index) => (index > 0 ? [$separator(), ...line] : line));

  element.splice(0, element.getChildrenSize(), [$createParagraphNode().append(...content)]);
}
