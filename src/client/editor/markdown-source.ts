/** The original Markdown stays intact until a visual edit. */
import {
  $addUpdateTag,
  $getNodeByKey,
  $getRoot,
  $getState,
  $setState,
  createState,
  defineExtension,
  mergeRegister,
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
  /** The Markdown of the content, which is the text it was read from until an edit. */
  read: () => string;
  /** Calls `onChange` with the value of each edit that changes it, which loading does not. */
  registerChange: (onChange: (value: string) => void) => () => void;
  /** Marks only the submitted revision as saved, even if typing continued. */
  save: () => { value: string; commit: () => void };
}

const sourceState = createState("source", {
  parse: (value) => (typeof value === "string" ? value : undefined),
});

/** The text of the source view, which is the value of the editor, or nothing while it is closed. */
export const $getSource = (): string | undefined => $getState($getRoot(), sourceState);

/** Opens the source view with a text or closes it, which is no change to undo. */
export const showSource = (editor: LexicalEditor, text: string | undefined): void =>
  baseUpdate(editor, () => $setState($getRoot(), sourceState, text));

/** Takes what is typed into the source view. */
export const typeSource = (editor: LexicalEditor, text: string): void =>
  historicUpdate(editor, () => $setState($getRoot(), sourceState, text), { mergeKey: ["source"] });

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

  return isHighlight || isSame($convertToMarkdownString);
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
    // Only imports have original spelling. A save alone says nothing about the visual tree.
    const imported = new WeakMap<object, string>();
    let current: string | undefined;
    let saved = revisionOf(editor);
    const isDirty = () => revisionOf(editor) !== saved;
    const visual = () =>
      imported.get(revisionOf(editor)) ?? editor.read("latest", $convertToMarkdownString);
    const read = () => editor.read("latest", $getSource) ?? visual();
    const take = (source: string, update: typeof baseUpdate): void => {
      imported.set(revisionOf(editor), source);
      update(editor, () => {
        $addUpdateTag(SAME_VALUE_TAG);
        $setState($getRoot(), sourceState, undefined);
        $convertFromMarkdownString(source);
      });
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
