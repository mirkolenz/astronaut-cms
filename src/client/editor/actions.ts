/**
 * What can be done to the blocks of the body from outside the text. Each is one
 * undo step, and the node is found by its key, so an action on a block that is
 * gone does nothing.
 */
import { $handleListInsertParagraph, $isListNode } from "@lexical/list";
import { $createTableNodeWithDimensions } from "@lexical/table";
import {
  $createParagraphNode,
  $createTextNode,
  $deepCopy,
  $getNodeByKey,
  $getSelection,
  $insertNodes,
  $isElementNode,
  $isRangeSelection,
  $setSelection,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { $dfs } from "@lexical/utils";
import type { ClientComponentDef } from "@/internal/user-config";
import { $isBlock, $isEmptyLine, $isObject, $selectNode, $textLines } from "@/client/editor/blocks";
import {
  $textBlockType,
  TEXT_BLOCK_TYPES,
  TEXT_BLOCKS,
  type TextBlockType,
} from "@/client/editor/block-types";
import { $pasteChildren, copyNodes } from "@/client/editor/clipboard";
import {
  $createComponentNode,
  $getComponent,
  $isComponentNode,
  $setComponent,
  $structuredChildren,
  ComponentBlockNode,
} from "@/client/editor/nodes/component-nodes";
import { $isImageNode, type Image } from "@/client/editor/nodes/image-node";
import {
  $blockAround,
  $canMoveTo,
  $insertBlocks,
  $movableAround,
  $selectNew,
  $movableOf,
  type Place,
} from "@/client/editor/placement";
import { useNodeValue } from "@/client/editor/use-editor-value";
import { newComponent, readProps, withProp } from "@/client/lib/component-tree";
import { editedText } from "@/client/lib/field-values";
import {
  movesOf,
  pasteClipboard,
  toastDenied,
  withClipboard,
  type ItemActions,
  type Offset,
} from "@/client/lib/item-actions";
import { historicUpdate } from "@/client/lib/page-history";
import { select } from "@/client/stores/inspector-store";

// Edits a node as one step of the history.
const editNode = (
  editor: LexicalEditor,
  key: NodeKey,
  $edit: (node: LexicalNode) => void,
  options?: Parameters<typeof historicUpdate>[2],
): void =>
  historicUpdate(
    editor,
    () => {
      const node = $getNodeByKey(key);

      if (node) $edit(node);
    },
    options,
  );

// ── Inserting ───────────────────────────────────────────────────────

export const $createTextBlock = (type: TextBlockType): LexicalNode =>
  TEXT_BLOCKS[type].$create([[]]).at(0) ?? $createParagraphNode();

export const $createTable = (): LexicalNode =>
  $createTableNodeWithDimensions(3, 3, { rows: true, columns: false });

/** A component with its default props, and within a line with its label as the text it needs. */
export function $createComponent(name: string, def: ClientComponentDef): LexicalNode {
  const inline = def.kind === "text";
  const withContent = def.children !== undefined;
  const node = $createComponentNode(newComponent(name, def), { inline, withContent });

  return inline && $isElementNode(node) ? node.append($createTextNode(def.label)) : node;
}

/**
 * Inserts a node after the block `at`, or at the selection. A block goes after
 * the one there, in place of an empty line, and what sits within a line gets one.
 */
export function insertBlock(
  editor: LexicalEditor,
  $create: () => LexicalNode,
  at?: NodeKey,
): NodeKey | undefined {
  let key: NodeKey | undefined;

  historicUpdate(
    editor,
    () => {
      const node = $create();
      const selection = $getSelection();

      key = node.getKey();

      if (node.isInline() && at === undefined && $isRangeSelection(selection)) {
        $insertNodes([node]);
      } else {
        // An empty item becomes a line for the block, with what is before and after it in lists of their own.
        while (at === undefined && $handleListInsertParagraph()) continue;

        const block = $isBlock(node) ? node : $createParagraphNode().append(node);
        const place = at === undefined ? $getSelection()?.getNodes()[0] : $getNodeByKey(at);
        // Next to `at` itself, also where it is among components alone.
        const $target = at === undefined ? $blockAround : $movableAround;

        $insertBlocks([block], place && $target(place));
      }

      $selectNew(node);
    },
    { takesFocus: true },
  );

  return key;
}

// ── Text blocks ─────────────────────────────────────────────────────

/** The blocks the selection touches. */
export const $selectedBlocks = (): LexicalNode[] => [
  ...new Set(($getSelection()?.getNodes() ?? []).flatMap((node) => $blockAround(node) ?? [])),
];

/** The types a block of text can become with all that is in it, code being text alone. */
export function $turnableTypes(block: LexicalNode): TextBlockType[] {
  if ($textBlockType(block) === undefined) return [];

  const objects = $dfs(block).filter(({ node }) => !node.is(block) && $isObject(node));
  const hasInlineOnly = objects.every(({ node }) => node.isInline());

  return TEXT_BLOCK_TYPES.filter((type) =>
    type === "code" ? objects.length === 0 : hasInlineOnly,
  );
}

function $turnInto(block: LexicalNode, type: TextBlockType): void {
  if (
    !$isElementNode(block) ||
    $textBlockType(block) === type ||
    !$turnableTypes(block).includes(type)
  )
    return;

  // A list keeps the lists within its items, which turn along with it.
  if ($isListNode(block) && (type === "bullet" || type === "number" || type === "check")) {
    for (const { node } of $dfs(block)) if ($isListNode(node)) node.setListType(type);

    return;
  }

  const selection = $getSelection()?.clone();
  const selected = selection?.getNodes().some((node) => node.is(block) || block.isParentOf(node));
  const blocks = TEXT_BLOCKS[type].$create($textLines(block));

  for (const next of blocks) block.insertBefore(next);

  block.remove();

  if (!$isRangeSelection(selection) || !selected) return;

  // The text moves along with the selection in it, but for that of code and of an empty line.
  const kept = selection
    .getStartEndPoints()
    .every(({ key, type }) => type === "text" && $getNodeByKey(key)?.isAttached());

  if (kept) $setSelection(selection);
  else blocks.at(-1)?.selectEnd();
}

/** Turns the text blocks the selection touches into another type. */
export function $turnSelectionInto(type: TextBlockType): void {
  for (const block of $selectedBlocks()) $turnInto(block, type);
}

/** Turns a text block into another type, with the caret at its end. */
export const turnInto = (editor: LexicalEditor, type: TextBlockType, key: NodeKey): void =>
  editNode(
    editor,
    key,
    (block) => {
      if ($isElementNode(block)) block.selectEnd();

      $turnInto(block, type);
    },
    { takesFocus: true },
  );

// ── Blocks as a whole ───────────────────────────────────────────────

// A block moves past the empty lines, which are no part of the file.
function $neighbor(node: LexicalNode, offset: Offset): LexicalNode | null {
  const next = (from: LexicalNode | undefined) =>
    (offset < 0 ? from?.getPreviousSibling() : from?.getNextSibling()) ?? null;
  let neighbor = next($movableOf(node));

  while ($isEmptyLine(neighbor)) neighbor = next(neighbor);

  return neighbor;
}

/** Moves a block before or after another, or into it, where it may go. It stays the node it is. */
export const moveBlock = (
  editor: LexicalEditor,
  key: NodeKey,
  target: NodeKey,
  place: Place,
): void =>
  editNode(editor, key, (node) => {
    const other = $getNodeByKey(target);

    if (!other || !$canMoveTo(node, other, place)) return;

    const [block, to] = [$movableOf(node), $movableOf(other)];

    if (!block || !to) return;

    if (place === "before") to.insertBefore(block);
    else if (place === "after") to.insertAfter(block);
    else if ($isElementNode(to)) {
      const line = to.getFirstChild();

      to.append(block);

      // The line only held the place for the caret.
      if (to.getChildrenSize() === 2 && $isEmptyLine(line)) line.remove();
    }
  });

export const removeBlock = (editor: LexicalEditor, key: NodeKey): void =>
  editNode(editor, key, (node) => {
    const block = $movableOf(node) ?? node;
    const parent = block.getParent();

    block.selectNext();
    block.remove();

    // There is no place for the caret between components alone.
    if (parent && $structuredChildren(parent)) $selectNode(parent);
  });

async function copyBlock(editor: LexicalEditor, key: NodeKey): Promise<boolean> {
  const copied = await copyNodes(editor, () => {
    const node = $getNodeByKey(key);

    return node ? [$movableOf(node) ?? node] : [];
  });

  if (!copied) toastDenied();

  return copied;
}

/** What can be done to a block, rendered anew as the ways it can move change. */
export function useBlockActions(editor: LexicalEditor, key: NodeKey): ItemActions {
  const up = useNodeValue(editor, key, (node) => $neighbor(node, -1) !== null);
  const down = useNodeValue(editor, key, (node) => $neighbor(node, 1) !== null);

  return withClipboard(
    {
      move: movesOf(
        (offset) => (offset < 0 ? up : down) ?? false,
        (offset) =>
          editNode(editor, key, (node) => {
            const block = $movableOf(node);
            const neighbor = $neighbor(node, offset);

            if (!block || !neighbor) return;

            if (offset < 0) neighbor.insertBefore(block);
            else neighbor.insertAfter(block);
          }),
      ),
      duplicate: () =>
        editNode(editor, key, (node) => {
          const block = $movableOf(node) ?? node;
          const copy = $deepCopy(block);

          block.insertAfter(copy);
          $selectNew(copy);
        }),
      remove: () => removeBlock(editor, key),
    },
    () => copyBlock(editor, key),
  );
}

// ── What a block holds ──────────────────────────────────────────────

/** Sets a prop of a component, where typing into one text merges into one step. */
export function setProp(editor: LexicalEditor, key: NodeKey, name: string, value: unknown): void {
  const before = editor.read("latest", () => {
    const node = $getNodeByKey(key);

    return $isComponentNode(node) ? readProps($getComponent(node))[name] : undefined;
  });
  const typed = editedText(before, value);

  editNode(
    editor,
    key,
    (node) => {
      if ($isComponentNode(node)) $setComponent(node, withProp($getComponent(node), name, value));
    },
    { mergeKey: typed && [key, name, ...typed] },
  );
}

/** Sets what an image has, where typing into one text merges into one step. */
export const updateImage = (editor: LexicalEditor, key: NodeKey, change: Partial<Image>): void =>
  editNode(
    editor,
    key,
    (node) => {
      if ($isImageNode(node)) node.setImage({ ...node.getImage(), ...change });
    },
    { mergeKey: "src" in change ? undefined : [key, ...Object.keys(change)] },
  );

// The added children are selected, so their props can be filled in.
function appendChildren(
  editor: LexicalEditor,
  parent: NodeKey,
  $append: (node: ComponentBlockNode) => LexicalNode[],
): void {
  let added: LexicalNode | undefined;

  editNode(editor, parent, (node) => {
    if (node instanceof ComponentBlockNode) [added] = $append(node);
  });

  if (added) select({ block: added.getKey() }, { reveal: true });
}

/** Adds a component to the children of one that consists of components. */
export const addChild = (
  editor: LexicalEditor,
  parent: NodeKey,
  name: string,
  def: ClientComponentDef,
): void =>
  appendChildren(editor, parent, (node) => {
    const child = $createComponent(name, def);

    node.append(child);

    return [child];
  });

/** Pastes the components on the clipboard as the children of one that consists of components. */
export async function pasteChildren(editor: LexicalEditor, parent: NodeKey): Promise<void> {
  await pasteClipboard((text) =>
    appendChildren(editor, parent, (node) => $pasteChildren(node, text)),
  );
}
