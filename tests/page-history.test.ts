import "@tests/fixtures/client";
import { expect, it } from "vitest";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  HISTORY_MERGE_TAG,
  REDO_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
} from "lexical";
import { registerHistory } from "@lexical/history";
import {
  clearPageHistory,
  historicUpdate,
  pageHistory,
  registerPageHistory,
} from "@/client/lib/page-history";
import { newEditor } from "@tests/fixtures/editor";

const setText = (value: string) => () =>
  $getRoot()
    .clear()
    .append($createParagraphNode().append($createTextNode(value)));

const texts = (...editors: LexicalEditor[]) =>
  editors.map((editor) => editor.read(() => $getRoot().getTextContent()));

// Two editors sharing the page's history, as the body and the forms do.
function sharingEditors(): [LexicalEditor, LexicalEditor] {
  const sharing = () => {
    const editor = newEditor();

    registerHistory(editor, pageHistory, 300);
    registerPageHistory(editor);

    return editor;
  };

  clearPageHistory();

  return [sharing(), sharing()];
}

it("undoes a change made from outside an editor in order with those of another editor", () => {
  const [forms, body] = sharingEditors();

  body.update(setText("b0"), { discrete: true });
  forms.update(setText("n1"), { discrete: true });
  forms.update(setText("n2"), { discrete: true });
  historicUpdate(body, setText("b1"));

  body.dispatchCommand(UNDO_COMMAND, undefined);
  expect(texts(forms, body)).toEqual(["n2", "b0"]);

  body.dispatchCommand(UNDO_COMMAND, undefined);
  expect(texts(forms, body)).toEqual(["n1", "b0"]);

  body.dispatchCommand(REDO_COMMAND, undefined);
  body.dispatchCommand(REDO_COMMAND, undefined);
  expect(texts(forms, body)).toEqual(["n2", "b1"]);
});

// Lexical renders a mounting editor anew as such an update.
it("records no step for an update merged in an editor other than the last one", () => {
  const [forms, body] = sharingEditors();

  body.update(setText("b0"), { discrete: true });
  forms.update(setText("n1"), { discrete: true });
  forms.update(setText("n2"), { discrete: true });

  const depth = pageHistory.undoStack.length;

  body.update(setText("b0"), { discrete: true, tag: HISTORY_MERGE_TAG });
  expect(pageHistory.undoStack).toHaveLength(depth);
});

it("undoes an insert after discarding a draft in a different editor", () => {
  const [forms, body] = sharingEditors();

  body.update(setText("b0"), { discrete: true });
  // Discarding the changes clears the history, while the editors keep their states.
  clearPageHistory();
  forms.update(setText("n1"), { discrete: true });
  body.update(setText("b1"), { discrete: true });

  body.dispatchCommand(UNDO_COMMAND, undefined);
  expect(texts(forms, body)).toEqual(["n1", "b0"]);
});
