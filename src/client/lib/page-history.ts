/** One native history shared by the body editor and the page's forms. */
import {
  $addUpdateTag,
  $getRoot,
  $getSelection,
  $getState,
  $hasUpdateTag,
  $isRangeSelection,
  $setState,
  COMMAND_PRIORITY_CRITICAL,
  HISTORIC_TAG,
  HISTORY_MERGE_TAG,
  HISTORY_PUSH_TAG,
  REDO_COMMAND,
  RootNode,
  SKIP_DOM_SELECTION_TAG,
  UNDO_COMMAND,
  createState,
  mergeRegister,
  type EditorState,
  type LexicalEditor,
  type UpdateListenerPayload,
} from "lexical";
import {
  createEmptyHistoryState,
  type HistoryState,
  type HistoryStateEntry,
} from "@lexical/history";
import type { ValuePath } from "@/client/lib/field-values";

/** The history of the page, which starts over with each page. */
export const pageHistory: HistoryState = createEmptyHistoryState();

const listeners = new Set<() => void>();

/** Tells whoever shows the history that its stacks may have changed, as every change of them does. */
function historyChanged(): void {
  for (const listener of listeners) listener();
}

/** For `useSyncExternalStore`, so the undo and redo controls read the stacks themselves. */
export function subscribeHistory(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export const canUndo = (): boolean => pageHistory.undoStack.length > 0;

export const canRedo = (): boolean => pageHistory.redoStack.length > 0;

/** Keystrokes in one field within this window make a single undo step. */
const MERGE_WINDOW = 1000;

let lastEdit: { key: ValuePath; at: number; state: EditorState } | undefined;

const revisionState = createState("revision", { parse: (): object => ({}) });

/** What an editor holds, as an object that every edit replaces and an undo brings back. */
export const revisionOf = (editor: LexicalEditor): object =>
  editor.getEditorState().read(() => $getState($getRoot(), revisionState));

/** Marks an update that reads the content anew from a text, which is the one it has. */
export const SAME_VALUE_TAG = "cms-same-value";

/** Marks a change of the content, also where its undo step is merged into the last one. */
const EDIT_TAG = "cms-edit";

const STEPLESS_TAG = "cms-stepless";

/** The tags of an update without an undo step, where `HISTORIC_TAG` alone is that of an undo. */
export const STEPLESS_TAGS = [HISTORIC_TAG, STEPLESS_TAG];

let lastStep: object | undefined;

/** Gives each edit of an editor a revision, with `isSame` for whether an update left its content as it was. */
export const registerRevisions = (
  editor: LexicalEditor,
  isSame: (update: UpdateListenerPayload) => boolean,
): (() => void) =>
  mergeRegister(
    // The transform of the root comes last, and with every change of the content.
    editor.registerNodeTransform(RootNode, (root) => {
      const revision = revisionOf(editor);

      if ($getState(root, revisionState) !== revision || $hasUpdateTag(SAME_VALUE_TAG)) return;
      if (!$hasUpdateTag(EDIT_TAG) && [HISTORY_MERGE_TAG, HISTORIC_TAG].some($hasUpdateTag)) return;

      $setState(root, revisionState, {});

      if (revision === lastStep) $addUpdateTag(HISTORY_PUSH_TAG);
    }),
    // Those come without an edit, such as for highlighted code, unless they share its update.
    editor.registerUpdateListener((update) => {
      const { tags, prevEditorState, dirtyElements } = update;
      const isUndo = tags.has(HISTORIC_TAG) && !tags.has(STEPLESS_TAG);

      if (
        dirtyElements.size > 0 &&
        !isUndo &&
        !tags.has(SAME_VALUE_TAG) &&
        prevEditorState.read(() => $getState($getRoot(), revisionState)) === revisionOf(editor) &&
        !isSame(update)
      )
        editor.update(() => $setState($getRoot(), revisionState, {}), {
          discrete: true,
          tag: [HISTORY_MERGE_TAG, EDIT_TAG],
        });
    }),
  );

/** Has the next edit of an editor start an undo step, so that one leads back to what it holds. */
export function endStep(editor: LexicalEditor): void {
  lastEdit = undefined;
  lastStep = revisionOf(editor);
}

export function clearPageHistory(): void {
  // In place, since the editors sharing the history hold on to its stacks.
  pageHistory.undoStack.length = 0;
  pageHistory.redoStack.length = 0;
  pageHistory.current = null;
  lastEdit = undefined;
  historyChanged();
}

/**
 * Changes an editor from outside it as one undo step. Changes sharing a
 * `mergeKey`, such as typing into one field, merge into one step while they
 * follow each other closely, and only right on top of each other, never across
 * another change or an undo. The focus stays where it is, unless the editor
 * `takesFocus` with the selection the change makes.
 */
export function historicUpdate(
  editor: LexicalEditor,
  change: () => void,
  { mergeKey, takesFocus = false }: { mergeKey?: ValuePath; takesFocus?: boolean } = {},
): void {
  const at = Date.now();
  const merge =
    pageHistory.current?.editor === editor &&
    mergeKey !== undefined &&
    lastEdit?.key.length === mergeKey.length &&
    lastEdit.key.every((part, index) => part === mergeKey[index]) &&
    at - lastEdit.at < MERGE_WINDOW &&
    lastEdit.state === editor.getEditorState();

  // The step goes back to the selection as it is, and needs a state to go back to
  // for the first edit after discarding a draft.
  if (!pageHistory.current || pageHistory.current.editor === editor)
    pageHistory.current = { editor, editorState: editor.getEditorState() };

  editor.update(change, {
    discrete: true,
    tag: [
      EDIT_TAG,
      merge ? HISTORY_MERGE_TAG : HISTORY_PUSH_TAG,
      ...(takesFocus ? [] : [SKIP_DOM_SELECTION_TAG]),
    ],
  });
  lastEdit =
    mergeKey === undefined ? undefined : { key: mergeKey, at, state: editor.getEditorState() };

  if (takesFocus) focusInPlace(editor);
}

/** Moves the focus into an editor with the selection it has, without scrolling. */
export function focusInPlace(editor: LexicalEditor): void {
  const root = editor.getRootElement();

  if (!root) return;

  root.focus({ preventScroll: true });

  // The browser puts a caret where there is none, such as with a block selected as a whole.
  if (!editor.read("latest", () => $isRangeSelection($getSelection())))
    root.ownerDocument.getSelection()?.removeAllRanges();
}

/** Changes an editor from outside it without an undo step, as where its history starts from. */
export function baseUpdate(editor: LexicalEditor, change: () => void): void {
  editor.update(change, { discrete: true, tag: [...STEPLESS_TAGS, SKIP_DOM_SELECTION_TAG] });
  pageHistory.current = { editor, editorState: editor.getEditorState() };
}

/** Drops the undo steps of an editor, such as one that is gone or has other content by now. */
export function forgetEditor(editor: LexicalEditor): void {
  for (const stack of [pageHistory.undoStack, pageHistory.redoStack])
    stack.splice(0, stack.length, ...stack.filter((entry) => entry.editor !== editor));

  if (pageHistory.current?.editor === editor) pageHistory.current = null;

  historyChanged();
}

/** Shares the page's history with an editor that already records into it. */
export function registerPageHistory(editor: LexicalEditor): () => void {
  const prepare = (stack: HistoryStateEntry[]) => {
    const entry = stack.at(-1);

    const focused = entry?.editor.getRootElement()?.ownerDocument.activeElement;

    // Restoring another editor's caret would pull the focus into it, where it only goes from its popup.
    if (entry && entry.editor !== editor && !focused?.closest("[data-editor-popup]"))
      entry.editorState = entry.editorState.clone(null);

    return false;
  };

  return mergeRegister(
    editor.registerCommand(
      UNDO_COMMAND,
      () => prepare(pageHistory.undoStack),
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      REDO_COMMAND,
      () => prepare(pageHistory.redoStack),
      COMMAND_PRIORITY_CRITICAL,
    ),
    // Lexical renders a mounting editor anew as a merge, which it cannot merge
    // into another editor's step, so it records a step that changes nothing.
    editor.registerUpdateListener(({ tags, prevEditorState }) => {
      const top = pageHistory.undoStack.at(-1);

      if (
        tags.has(HISTORY_MERGE_TAG) &&
        !tags.has(HISTORY_PUSH_TAG) &&
        top?.editor === editor &&
        top.editorState === prevEditorState
      )
        pageHistory.undoStack.pop();

      historyChanged();
    }),
  );
}
