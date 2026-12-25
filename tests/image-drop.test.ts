import "@tests/fixtures/client";
import { expect, it } from "vitest";
import {
  $createParagraphNode,
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
} from "lexical";
import { placeImages } from "@/client/editor/image-drop";
import { openEditor } from "@tests/fixtures/editor";

it("puts images in the order they were dropped, whichever lands first, and leaves the caret", () => {
  const { editor, key, read } = openEditor("one\n\ntwo");
  const landed = new Map<string, number>();
  const text = key((node) => $isTextNode(node) && node.getTextContent() === "one");
  const at = editor.read(() => $getNodeByKey(text)?.getParentOrThrow().getKey());
  const drop = (src: string, order: number) =>
    placeImages(editor, [src], { at, order, landed, selects: false });

  editor.update(() => $getNodeByKey(text)?.selectEnd(), { discrete: true });
  drop("b.png", 2);
  drop("a.png", 1);
  drop("c.png", 3);

  expect(read()).toBe("one\n\n![](a.png)\n\n![](b.png)\n\n![](c.png)\n\ntwo");
  editor.read(() => {
    const selection = $getSelection();

    expect($isRangeSelection(selection) && selection.anchor.key).toBe(text);
  });
});

it.each([[[2, 1, 3]], [[4, 3, 2, 1]], [[2, 4, 1, 3]]])(
  "keeps that order where they were dropped on an empty line and land as %j",
  (orders) => {
    const { editor, key, read } = openEditor("one\n\ntwo");
    const landed = new Map<string, number>();
    const text = key((node) => $isTextNode(node) && node.getTextContent() === "one");
    let at: string | undefined;

    editor.update(
      () => {
        const line = $createParagraphNode();

        $getNodeByKey(text)?.getParentOrThrow().insertAfter(line);
        at = line.getKey();
      },
      { discrete: true },
    );

    for (const order of orders)
      placeImages(editor, [`${order}a`, `${order}b`], { at, order, landed, selects: false });

    const images = orders
      .map((_, index) => index + 1)
      .flatMap((order) => [`![](${order}a)`, `![](${order}b)`]);

    expect(read()).toBe(["one", ...images, "two"].join("\n\n"));
  },
);
