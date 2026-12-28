/** The original Markdown stays intact, but for the blocks of a visual edit. */
import {
  $addUpdateTag,
  $getNodeByKey,
  $getRoot,
  $getState,
  $setState,
  createState,
  defineExtension,
  mergeRegister,
  type EditorState,
  type NodeKey,
  type UpdateListenerPayload,
  type LexicalEditor,
} from "lexical";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  MdastExtension,
} from "@lexical/mdast";
import { $isCodeNode } from "@lexical/code-core";
import { $parseMarkdown } from "@/client/editor/markdown";
import { $mergeEdits, type Origin } from "@/client/editor/source-edits";
import {
  SAME_VALUE_TAG,
  baseUpdate,
  endStep,
  forgetEditor,
  historicUpdate,
  registerRevisions,
  revisionOf,
} from "@/client/lib/page-history";
import { errorMessage } from "@/shared/errors";
import { weakMemo } from "@/shared/memo";
import { trimBody } from "@/shared/text-edits";

export interface MarkdownSource {
  /** Whether there are edits since the value was loaded or saved. */
  isDirty: () => boolean;
  /** Returns why a Markdown text has no reading, or nothing if it has one. */
  check: (text: string) => string | undefined;
  /**
   * Replaces the content and closes the source view, or opens that with the
   * Markdown and returns why it has no reading. Without edits, a value loaded,
   * saved or reported last stays as it is.
   */
  load: (source: string) => string | undefined;
  /** Switches to visual editing or reports why the current source cannot be opened. */
  apply: () => string | undefined;
  /** The Markdown of the content, which is the text it was read from but for the blocks edited since. */
  read: () => string;
  /** Calls `onChange` with the value of each edit that changes it, which loading does not. */
  registerChange: (onChange: (value: string) => void) => () => void;
  /** Marks only the submitted revision as saved, even if typing continued. */
  save: () => { value: string; commit: () => void };
}

const sourceState = createState("source", {
  parse: (value) => (typeof value === "string" ? value : undefined),
});

const originState = createState("origin", { parse: (): Origin | undefined => undefined });

/** The text of the source view, which is the value of the editor, or nothing while it is closed. */
export const $getSource = (): string | undefined => $getState($getRoot(), sourceState);

/** Opens the source view with a text or closes it, which is no change to undo. */
export const showSource = (editor: LexicalEditor, text: string | undefined): void =>
  baseUpdate(editor, () => $setState($getRoot(), sourceState, text));

/** Takes what is typed into the source view. */
export const typeSource = (editor: LexicalEditor, text: string): void =>
  historicUpdate(editor, () => $setState($getRoot(), sourceState, text), { mergeKey: ["source"] });

/** Prints each state of an editor once, however many ask. */
const printerOf = weakMemo((editor: LexicalEditor) =>
  weakMemo((state: EditorState) => state.read($convertToMarkdownString, { editor })),
);

/** Whether an update left the content as it was, such as by highlighting code. */
function isSameContent(
  editor: LexicalEditor,
  { editorState, prevEditorState, dirtyElements, dirtyLeaves }: UpdateListenerPayload,
): boolean {
  const isSame = ($read: () => string | null) => {
    const after = editorState.read($read, { editor });

    return after !== null && after === prevEditorState.read($read, { editor });
  };
  const $code = (key: NodeKey) => {
    const node = $getNodeByKey(key);

    return $isCodeNode(node) ? `${node.getLanguage()}\n${node.getTextContent()}` : null;
  };
  const isCodeChild = (key: NodeKey): boolean => {
    const $read = () => $isCodeNode($getNodeByKey(key)?.getParent());

    return editorState.read($read, { editor }) || prevEditorState.read($read, { editor });
  };
  // Told apart first, since each block comes in many updates.
  const isHighlight =
    dirtyElements.keys().every((key) => key === "root" || isSame(() => $code(key))) &&
    dirtyLeaves.values().every(isCodeChild);

  const print = printerOf(editor);

  return isHighlight || print(editorState) === print(prevEditorState);
}

/** The Markdown of an editor, as its output. */
export const MarkdownSourceExtension = defineExtension({
  name: "cms/markdown-source",
  dependencies: [MdastExtension],
  config: {
    /** Checks whether the editor can read the source, inside a Lexical read. */
    $validate: (source: string): string | undefined => {
      $parseMarkdown(source);

      return undefined;
    },
    /** Takes note of whether there are edits since the value was loaded or saved. */
    onDirty: (_isDirty: boolean): void => {},
  },
  build(editor, { $validate, onDirty }): MarkdownSource {
    let current: string | undefined;
    let saved = revisionOf(editor);
    const isDirty = () => revisionOf(editor) !== saved;
    const print = () => printerOf(editor)(editor.getEditorState());
    const visual = () =>
      editor.read("latest", () => {
        const origin = $getState($getRoot(), originState);

        return origin ? $mergeEdits(origin, print()) : print();
      });
    const read = () => editor.read("latest", $getSource) ?? visual();
    const take = (source: string, update: typeof baseUpdate): void => {
      const origin: Origin = { source };

      // In the state, so an undo brings back the origin of the content as well.
      update(editor, () => {
        $addUpdateTag(SAME_VALUE_TAG);
        $setState($getRoot(), sourceState, undefined);
        $setState($getRoot(), originState, origin);
        $convertFromMarkdownString(source);
      });
      // Only now, since the transforms of the update can change it.
      origin.print = print();
    };

    const check = (text: string): string | undefined => {
      try {
        return editor.read("latest", () => $validate(text));
      } catch (error) {
        return errorMessage(error);
      }
    };

    return {
      isDirty,
      check,
      load(source) {
        // Such as the value a save gives back.
        if (!isDirty() && source === current) return undefined;

        const message = check(source);

        current = source;
        forgetEditor(editor);

        if (message === undefined) take(source, baseUpdate);
        else showSource(editor, source);

        saved = revisionOf(editor);
        onDirty(false);

        return message;
      },
      apply() {
        const source = editor.read("latest", $getSource);

        if (source === undefined) return;

        const message = check(source);

        if (message === undefined) take(source, source === visual() ? baseUpdate : historicUpdate);

        return message;
      },
      read,
      registerChange: (onChange) =>
        editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
          if (current === undefined || (dirtyElements.size === 0 && dirtyLeaves.size === 0)) return;

          const value = read();

          if (value === current) return;

          current = value;
          saved = revisionOf(editor);
          onChange(value);
        }),
      save() {
        const value = trimBody(read());
        const revision = revisionOf(editor);

        endStep(editor);

        return {
          value,
          commit() {
            current = value;
            saved = revision;
            onDirty(isDirty());
          },
        };
      },
    };
  },
  register: (editor, { onDirty }, state) => {
    const { isDirty } = state.getOutput();

    return mergeRegister(
      registerRevisions(editor, (update) => isSameContent(editor, update)),
      editor.registerUpdateListener(() => onDirty(isDirty())),
      // A closing editor takes its edits along, though detaching it reports them once more.
      () => onDirty(false),
    );
  },
});
