import "@tests/fixtures/client";
import { afterEach, expect, it } from "vitest";
import {
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $isParagraphNode,
  $isTextNode,
  HISTORY_MERGE_TAG,
} from "lexical";
import { buildEditorFromExtensions, getExtensionDependencyFromEditor } from "@lexical/extension";
import { bodyExtensions } from "@/client/editor/extensions";
import { $dropMenuSlash, openInsertMenu } from "@/client/editor/insert-menu";
import {
  $getSource,
  MarkdownSourceExtension,
  showSource,
  typeSource,
} from "@/client/editor/markdown-source";
import { $isCodeNode } from "@lexical/code-core";
import { $createListItemNode, $createListNode, $isListNode } from "@lexical/list";
import { historicUpdate } from "@/client/lib/page-history";
import { registerBodyEditor, select } from "@/client/stores/inspector-store";
import { redo, resetForms, undo } from "@/client/stores/form-store";
import { usePageStore } from "@/client/stores/page-store";
import { openEditor } from "@tests/fixtures/editor";
import { settle } from "@tests/fixtures/settle";

afterEach(resetForms);

const isDirty = () => usePageStore.getState().bodyDirty;

it("loads an unreadable body once it is repaired, and saves its text until then", () => {
  const editor = buildEditorFromExtensions(bodyExtensions.mdx);
  const { apply, load, save } = getExtensionDependencyFromEditor(
    editor,
    MarkdownSourceExtension,
  ).output;

  expect(load("<Broken>")).toBeTypeOf("string");
  expect([save().value, isDirty()]).toEqual(["<Broken>", false]);

  typeSource(editor, "* repaired\n");
  expect([save().value, isDirty()]).toEqual(["* repaired", true]);

  save().commit();
  apply();
  expect([editor.read($getSource), save().value, isDirty()]).toEqual([
    undefined,
    "* repaired",
    false,
  ]);

  undo();
  expect(editor.read($getSource)).toBe("* repaired\n");
  undo();
  expect([save().value, isDirty()]).toEqual(["<Broken>", true]);
});

it("has edits until what was saved last is back, also by an undo across a save", async () => {
  const { editor, load, save } = openEditor("a\n");
  const type = async (text: string) => {
    editor.update(() => $getRoot().getLastDescendant()?.selectEnd().insertText(text));
    await Promise.resolve();
  };
  const steps = () => [save().value, isDirty()];

  expect(isDirty()).toBe(false);
  await type("b");

  const running = save();

  await type("c");
  running.commit();
  expect(steps()).toEqual(["abc", true]);

  undo();
  expect(steps()).toEqual(["ab", false]);
  undo();
  expect(steps()).toEqual(["a", true]);
  redo();
  redo();
  save().commit();
  // As the save gives it back.
  load("abc");
  expect(steps()).toEqual(["abc", false]);

  // As Lexical highlights code once its language is there.
  editor.update(() => $getRoot().getFirstChild()?.markDirty(), {
    discrete: true,
    tag: HISTORY_MERGE_TAG,
  });
  expect(isDirty()).toBe(false);

  load("new\n");
  expect(steps()).toEqual(["new", false]);
});

it("imports saved source into the visual tree and keeps edits made during the save", () => {
  const { apply, editor, load, read, save } = openEditor("old");

  showSource(editor, read());
  typeSource(editor, "new");

  const pending = save();

  typeSource(editor, "newer");
  pending.commit();
  expect([read(), isDirty()]).toEqual(["newer", true]);

  undo();
  expect([read(), isDirty()]).toEqual(["new", false]);
  load("new");
  apply();
  expect(editor.read(() => $getRoot().getTextContent())).toBe("new");

  editor.update(() => $getRoot().getLastDescendant()?.selectEnd().insertText("!"), {
    discrete: true,
  });
  expect([save().value, isDirty()]).toEqual(["new!", true]);
});

it("saves no slash that only opened the menu, which then goes without an edit", async () => {
  const { editor, key, save } = openEditor("a");

  openInsertMenu(editor, key($isParagraphNode));
  expect(save().value).toBe("a");
  save().commit();

  const slash = key((node) => $isTextNode(node) && node.getTextContent() === "/");

  editor.update(() => $dropMenuSlash(slash), { discrete: true, tag: HISTORY_MERGE_TAG });
  expect([save().value, isDirty()]).toEqual(["a", false]);
});

it("has an edit for any change of the content, whatever shares its update", async () => {
  const { editor, key, save } = openEditor("a\n\n~~~js\nb\n~~~");
  const last = key($isTextNode);
  const code = key($isCodeNode);
  const saved = () => {
    const { value, commit } = save();

    commit();

    return value;
  };
  const type = () => $getNodeByKey(last)?.selectEnd().insertText("x");
  // What an update does that is not one of its own, as from a command.
  const others: Record<string, () => void> = {
    "a closing menu": () => editor.update(() => {}, { tag: HISTORY_MERGE_TAG }),
    "highlighted code": () =>
      editor.update(() => $getNodeByKey(code)?.markDirty(), { tag: HISTORY_MERGE_TAG }),
    "a selection": () => select(code),
    "no selection": () => select(null),
    "a source view": () => showSource(editor, undefined),
    "an edit of its own": () => historicUpdate(editor, () => {}, { mergeKey: ["a"] }),
  };

  registerBodyEditor(editor);

  for (const [name, run] of Object.entries(others)) {
    const before = saved();

    run();
    await settle();
    expect([save().value, isDirty()], name).toEqual([before, false]);

    for (const edit of [
      () => editor.update(() => [type(), run()]),
      () => [editor.update(type), run()],
    ]) {
      const value = saved();

      edit();
      await settle();
      expect([save().value, isDirty()], name).toEqual([value.replace("\n", "x\n"), true]);
    }
  }
});

it("undoes the edits of the source view in order with those of the body", () => {
  const { apply, editor, key, read } = openEditor("First\n\n* list\n");
  const source = () => editor.read($getSource);
  const line = key($isParagraphNode);

  editor.update(() => $getNodeByKey(line)?.selectEnd().insertText("!"), { discrete: true });
  expect(read()).toBe("First!\n\n* list");

  showSource(editor, read());
  typeSource(editor, "Typed\n\n* list\n");
  apply();
  expect(read()).toBe("Typed\n\n* list\n");

  undo();
  expect(source()).toBe("Typed\n\n* list\n");
  undo();
  expect(source()).toBe("First!\n\n* list");
  undo();
  expect([source(), read()]).toEqual([undefined, "First\n\n* list\n"]);

  for (let step = 0; step < 3; step++) redo();

  expect([source(), read()]).toEqual([undefined, "Typed\n\n* list\n"]);
});

it("keeps what was typed in the source view until an edit, and goes back to it", () => {
  const { apply, editor, key, read } = openEditor("*a*\n\nb\n");

  showSource(editor, read());
  typeSource(editor, "*a*\n\n\nb\n");
  apply();
  expect(read()).toBe("*a*\n\n\nb\n");

  const line = key((node) => $isParagraphNode(node) && node.getTextContent() === "b");

  editor.update(() => $getNodeByKey(line)?.selectEnd().insertText("!"), { discrete: true });
  expect(read()).toBe("_a_\n\nb!");

  undo();
  expect(read()).toBe("*a*\n\n\nb\n");
  undo();
  undo();
  expect([editor.read($getSource), read()]).toEqual(["*a*\n\nb\n", "*a*\n\nb\n"]);
});

it.each([
  ["- a\n\n  - b\n\n  c", "bullet"],
  ["1. a\n\n   - b\n\n   c", "number"],
] as const)("keeps a new list apart from one it cannot show: %j", (source, type) => {
  const { editor, load, read } = openEditor(source);
  const $list = () =>
    $createListNode(type).append($createListItemNode().append($createTextNode("new")));

  editor.update(
    () => {
      const raw = $getRoot().getFirstChildOrThrow();

      raw.insertBefore($list());
      raw.insertAfter($list());
    },
    { discrete: true },
  );
  load(read());
  expect(editor.read(() => $getRoot().getChildren().filter($isListNode))).toHaveLength(2);
});
