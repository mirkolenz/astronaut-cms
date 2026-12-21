import { expect, it } from "vitest";
import { $getNodeByKey, $getSelection, $isNodeSelection } from "lexical";
import { $isComponentNode } from "@/client/editor/nodes/component-nodes";
import { getSelection, registerBodyEditor, select } from "@/client/stores/inspector-store";
import { openEditor } from "@tests/fixtures/editor";

it("shows what is selected in the body, and selects there what it shows", () => {
  const { editor, key } = openEditor("a\n\n<Note>\n  b\n</Note>");
  const unregister = registerBodyEditor(editor);
  const note = key($isComponentNode);
  const text = key((node) => node.getTextContent() === "b" && node.isParentOf(node) === false);
  const selected = () =>
    editor.read(() => {
      const selection = $getSelection();

      return $isNodeSelection(selection) && selection.has(note);
    });

  select({ block: note }, { field: ["title"] });
  expect(selected()).toBe(true);
  expect(getSelection()).toEqual({ block: note });

  select({ form: "a" });
  expect(selected()).toBe(false);

  editor.update(() => $getNodeByKey(text)?.selectStart(), { discrete: true });
  expect(getSelection()).toEqual({ block: note });

  editor.update(() => $getNodeByKey(note)?.remove(), { discrete: true });
  expect(getSelection()).toBeNull();
  unregister();
});
