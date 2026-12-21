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
import type { ValuePath } from "@/client/lib/field-values";
import { STEPLESS_TAGS } from "@/client/lib/page-history";

/** What the inspector shows: a block of the body, by its node, or a form of the page. */
type Selection = { block: NodeKey } | { form: string };

const NO_FIELD: ValuePath = [];

/**
 * The body editor, for what works on its content from outside it, and what the
 * inspector shows, with the value inside its fields it has opened, such as an
 * item of a list. There is one body editor at a time.
 */
const useInspectorStore = create<{
  editor: LexicalEditor | null;
  selection: Selection | null;
  /** Empty for the block itself, and for a form never so. */
  field: ValuePath;
}>()(() => ({ editor: null, selection: null, field: NO_FIELD }));

export const getBodyEditor = (): LexicalEditor | null => useInspectorStore.getState().editor;

export const useBodyEditor = (): LexicalEditor | null => useInspectorStore((state) => state.editor);

export const getSelection = (): Selection | null => useInspectorStore.getState().selection;

export const useSelection = (): Selection | null => useInspectorStore((state) => state.selection);

const blockOf = (selection: Selection | null): NodeKey | null =>
  selection && "block" in selection ? selection.block : null;

export const useSelectedField = (): ValuePath => useInspectorStore((state) => state.field);

/** The value of a form the inspector shows, empty for none. */
export const useFormField = (form: string): ValuePath =>
  useInspectorStore(({ selection, field }) =>
    selection && "form" in selection && selection.form === form ? field : NO_FIELD,
  );

/** Whether the inspector shows a block, or a component the caret is in. */
export const useIsSelected = (block: NodeKey): boolean =>
  useInspectorStore(({ selection }) => blockOf(selection) === block);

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
 * Shows a block or a form, or nothing, with the `field` it has opened. The
 * block is selected in the body too, so the keys act on it there. With
 * `reveal`, the body scrolls to it, for a selection made outside the body.
 */
export function select(
  selection: Selection | null,
  { field = NO_FIELD, reveal = false }: { field?: ValuePath; reveal?: boolean } = {},
): void {
  const { editor, selection: previous } = useInspectorStore.getState();
  const block = blockOf(selection);

  useInspectorStore.setState({ selection, field });

  // The caret stays in the block while the inspector moves among its fields.
  if (editor && (block === null || field.length === 0 || block !== blockOf(previous)))
    selectNode(editor, block);

  if (block && reveal)
    editor?.getElementByKey(block)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/**
 * Makes an editor the body of the page, where what the inspector shows follows
 * the selection, and goes with the block it is. Unless it `followsCaret`, that
 * is only a block selected as a whole.
 */
export function registerBodyEditor(editor: LexicalEditor, followsCaret = true): () => void {
  useInspectorStore.setState({ editor, selection: null, field: NO_FIELD });

  return mergeRegister(
    () => useInspectorStore.setState({ editor: null, selection: null, field: NO_FIELD }),
    editor.registerUpdateListener(({ editorState, prevEditorState }) => {
      const previous = prevEditorState.read($getSelection);
      const shown = blockOf(getSelection());
      const { moved, block, gone } = editorState.read(() => {
        const selection = $getSelection();

        return {
          moved: selection !== null && !selection.is(previous),
          block: $selectedBlock(followsCaret),
          gone: shown !== null && $getNodeByKey(shown) === null,
        };
      });

      if (moved ? block !== shown : gone)
        useInspectorStore.setState({
          selection: moved && block !== null ? { block } : null,
          field: NO_FIELD,
        });
    }),
  );
}
