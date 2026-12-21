import { create } from "zustand";
import {
  $findMatchingParent,
  $getNodeByKey,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  $setSelection,
  SKIP_SELECTION_FOCUS_TAG,
  mergeRegister,
  type LexicalEditor,
  type NodeKey,
} from "lexical";
import { $selectNode } from "@/client/editor/blocks";
import { $isComponentNode } from "@/client/editor/nodes/component-nodes";
import { STEPLESS_TAGS } from "@/client/lib/page-history";

/**
 * The body editor, for what works on its content from outside it, and the
 * block of it the inspector shows. There is one body editor at a time.
 */
const useInspectorStore = create<{
  editor: LexicalEditor | null;
  selection: NodeKey | null;
}>()(() => ({ editor: null, selection: null }));

export const getBodyEditor = (): LexicalEditor | null => useInspectorStore.getState().editor;

export const useBodyEditor = (): LexicalEditor | null => useInspectorStore((state) => state.editor);

export const getSelection = (): NodeKey | null => useInspectorStore.getState().selection;

export const useSelection = (): NodeKey | null => useInspectorStore((state) => state.selection);

/** Whether the inspector shows a block, or a component the caret is in. */
export const useIsSelected = (block: NodeKey): boolean =>
  useInspectorStore(({ selection }) => selection === block);

// What the selection of the body shows: the block selected as a whole, or the component around the caret.
function $selectedBlock(followsCaret: boolean): NodeKey | null {
  const selection = $getSelection();

  if ($isNodeSelection(selection)) return selection.getNodes()[0]?.getKey() ?? null;

  return followsCaret && $isRangeSelection(selection)
    ? ($findMatchingParent(selection.anchor.getNode(), $isComponentNode)?.getKey() ?? null)
    : null;
}

const $showsNode = (key: NodeKey | null): boolean => {
  const selection = $getSelection();

  return $isNodeSelection(selection) ? selection.has(key ?? "") : key === null;
};

// Selects a node as a whole, or none, without moving the focus. A change of the
// selection alone is no step of the history.
function selectNode(editor: LexicalEditor, key: NodeKey | null): void {
  if (editor.read("latest", () => $showsNode(key))) return;

  editor.update(
    () => {
      const node = key === null ? null : $getNodeByKey(key);

      if (node) $selectNode(node);
      else $setSelection(null);
    },
    { discrete: true, tag: [SKIP_SELECTION_FOCUS_TAG, ...STEPLESS_TAGS] },
  );
}

/**
 * Shows a block, or nothing. The block is selected in the body too, so the keys
 * act on it there. With `reveal`, the body scrolls to it, for a selection made outside the body.
 */
export function select(block: NodeKey | null, { reveal = false }: { reveal?: boolean } = {}): void {
  const { editor } = useInspectorStore.getState();

  useInspectorStore.setState({ selection: block });

  if (editor) selectNode(editor, block);

  if (block && reveal)
    editor?.getElementByKey(block)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/**
 * Makes an editor the body of the page, where what the inspector shows follows
 * the selection, and goes with the block it is. Unless it `followsCaret`, that
 * is only a block selected as a whole.
 */
export function registerBodyEditor(editor: LexicalEditor, followsCaret = true): () => void {
  useInspectorStore.setState({ editor, selection: null });

  return mergeRegister(
    () => useInspectorStore.setState({ editor: null, selection: null }),
    editor.registerUpdateListener(({ editorState, prevEditorState }) => {
      const previous = prevEditorState.read($getSelection);
      const shown = getSelection();
      const { moved, block, gone } = editorState.read(() => {
        const selection = $getSelection();

        return {
          moved: selection !== null && !selection.is(previous),
          block: $selectedBlock(followsCaret),
          gone: shown !== null && $getNodeByKey(shown) === null,
        };
      });

      if (moved ? block !== shown : gone)
        useInspectorStore.setState({ selection: moved ? block : null });
    }),
  );
}
