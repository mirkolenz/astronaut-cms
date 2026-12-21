import {
  $createParagraphNode,
  $getEditor,
  $getNearestNodeFromDOMNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  isDOMNode,
} from "lexical";
import type { LexicalEditor, LexicalNode, NodeKey } from "lexical";
import { $createImageNode } from "@/client/editor/nodes/image-node";
import { $isEmptyLine, $selectNode } from "@/client/editor/blocks";
import { $blockAround, $takesBlocks } from "@/client/editor/placement";
import { historicUpdate } from "@/client/lib/page-history";

interface Drop {
  /** The block the images were dropped on. */
  at: NodeKey | undefined;
  /** Counts up with every drop. */
  order: number;
  /** The order of the drop that each line of an image came with. */
  landed: Map<NodeKey, number>;
  /** Whether the last image takes the selection, which stays as it is otherwise. */
  selects: boolean;
}

/** The block under the pointer, or the one above it in a gap between two. */
export function $dropTarget({ target, clientY }: DragEvent): NodeKey | undefined {
  const editor = $getEditor();
  const node = (isDOMNode(target) ? $getNearestNodeFromDOMNode(target) : null) ?? $getRoot();
  const above = $takesBlocks(node)
    ? node.getChildren().findLast((child) => {
        const element = editor.getElementByKey(child.getKey());

        return element !== null && element.getBoundingClientRect().top <= clientY;
      })
    : undefined;

  return $blockAround(above ?? node)?.getKey();
}

/**
 * Puts dropped images after the block they were dropped on, or into it if it is
 * an empty line, and after those dropped there before. Returns the last image.
 */
export function placeImages(
  editor: LexicalEditor,
  sources: readonly string[],
  { at, order, landed, selects }: Drop,
): NodeKey | undefined {
  let image: LexicalNode | undefined;

  const isLater = (line: LexicalNode) => (landed.get(line.getKey()) ?? order) > order;

  historicUpdate(
    editor,
    () => {
      const dropped = at === undefined ? null : $getNodeByKey(at);
      const place = dropped ?? $getSelection()?.getNodes()[0];
      const block = place ? $blockAround(place) : null;

      for (const src of sources) {
        const line = $isEmptyLine(block) ? block : $createParagraphNode();

        if (!line.is(block)) {
          let previous = block ?? $getRoot().getLastChild();
          let next = previous?.getNextSibling();

          // Past all images that landed there, and back over the ones dropped later.
          while (next && landed.has(next.getKey())) {
            previous = next;
            next = next.getNextSibling();
          }

          while (previous && isLater(previous)) previous = previous.getPreviousSibling();

          if (previous) previous.insertAfter(line);
          else (block?.getParent() ?? $getRoot()).splice(0, 0, [line]);
        }

        image = $createImageNode({ src });
        line.append(image);
        landed.set(line.getKey(), order);
      }

      if (selects && image) $selectNode(image);
    },
    { takesFocus: selects },
  );

  return image?.getKey();
}
