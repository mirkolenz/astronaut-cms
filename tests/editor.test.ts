import "@tests/fixtures/client";
import { describe, expect, it, vi } from "vitest";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getNodeByKey,
  $getNodeByKeyOrThrow,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isTextNode,
  BEFORE_INPUT_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  FORMAT_TEXT_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_TAB_COMMAND,
  PASTE_COMMAND,
  UNDO_COMMAND,
  type LexicalNode,
} from "lexical";
import {
  $exportMimeTypeFromSelection,
  $generateJSONFromSelectedNodes,
  $generateNodesFromSerializedNodes,
  $insertGeneratedNodes,
} from "@lexical/clipboard";
import { $isCodeNode } from "@lexical/code-core";
import { $isHeadingNode, $isQuoteNode } from "@lexical/rich-text";
import { components } from "@tests/fixtures/user-config";
import {
  $createComponent,
  $createTextBlock,
  addChild,
  insertBlock,
  moveBlock,
  removeBlock,
  setProp,
  turnInto,
} from "@/client/editor/actions";
import { $selectNode } from "@/client/editor/blocks";
import { BLOCKS_TYPE } from "@/client/editor/clipboard";
import { bodyExtensions, fieldExtensions } from "@/client/editor/extensions";
import { $selectionOf } from "@/client/editor/markdown";
import { $getComponent, $isComponentNode } from "@/client/editor/nodes/component-nodes";
import { $createImageNode, $isImageNode } from "@/client/editor/nodes/image-node";
import { $isRawNode } from "@/client/editor/nodes/raw-node";
import { createOutline, type BlockInfo } from "@/client/editor/outline";
import { $canMoveTo } from "@/client/editor/placement";
import { readProps } from "@/client/lib/component-tree";
import { getForm, openForm, redo, resetForms, setField, undo } from "@/client/stores/form-store";
import { usePageStore } from "@/client/stores/page-store";
import { openEditor, type TestEditor } from "@tests/fixtures/editor";
import { settle } from "@tests/fixtures/settle";

const named = (name: string) => (node: LexicalNode) =>
  $isComponentNode(node) && $getComponent(node).name === name;

const text = (content: string) => (node: LexicalNode) =>
  $isTextNode(node) && node.getTextContent() === content;

// Puts the caret at the end of a text.
function caretAfter({ editor, key }: TestEditor, content: string): void {
  const node = key(text(content));

  editor.update(() => $getNodeByKey(node)?.selectEnd(), { discrete: true });
}

const type = ({ editor }: TestEditor, content: string) =>
  editor.update(() => $getSelection()?.insertText(content), { discrete: true });

const eventOf = <T extends object>(fields: T) =>
  Object.assign(new Event("", { cancelable: true }), fields);

const GALLERY = `# _Title_

<Gallery>
  <Tile
    src='a.png'
    alt={label}
    {...rest}
  />
  <Tile src='"b".png' />
</Gallery>

<Note>

* one
* two

<Figure src="c.png" />

</Note>
`;

describe("body", () => {
  it("writes an edited body as a whole, and keeps what its components hold", () => {
    const body = openEditor(GALLERY);

    expect(body.read()).toBe(GALLERY);
    setProp(body.editor, body.key(named("Figure")), "alt", "new");
    setProp(body.editor, body.key(named("Figure")), "items", [{ a: 1 }]);
    addChild(body.editor, body.key(named("Gallery")), "Tile", components.Figure!);
    expect(body.print()).toBe(`# _Title_

<Gallery>
  <Tile src="a.png" alt={label} {...rest} />

  <Tile src='"b".png' />

  <Tile />
</Gallery>

<Note>

* one
* two

<Figure src="c.png" alt="new" items={[{ a: 1 }]} />

</Note>`);
  });

  it("reads the lines of a prop as they were, wherever its component is", () => {
    const value = "a\n  b\n    c";

    for (const source of ["<Figure />", "a <Badge />"]) {
      const body = openEditor(source);

      setProp(body.editor, body.key($isComponentNode), "alt", value);

      const { editor, key } = openEditor(body.read());
      const component = key($isComponentNode);

      editor.read(() => {
        const node = $getNodeByKey(component);

        expect($isComponentNode(node) && readProps($getComponent(node))).toEqual({ alt: value });
      });
    }
  });

  it("wraps a long block component at its depth, and keeps one within a line whole", () => {
    const images = ["cover", "hero"].map((name) => ({ src: `/src/assets/${name}.svg`, alt: name }));
    const nested = "<Tabs>\n  <Tabs>\n    <Gallery />\n  </Tabs>\n</Tabs>";

    for (const source of [nested, "> <Gallery />", "a <Gallery /> b"]) {
      const body = openEditor(source);

      setProp(body.editor, body.key(named("Gallery")), "images", images);

      const written = body.read();
      const { editor, key } = openEditor(written);
      const gallery = key(named("Gallery"));

      editor.read(() => {
        const node = $getNodeByKey(gallery);

        expect($isComponentNode(node) && readProps($getComponent(node))).toEqual({ images });
      });
      expect(openEditor(written).read()).toBe(written);

      if (source === nested) {
        expect(written).toContain(`
    <Gallery
      images={[
        { src: "/src/assets/cover.svg", alt: "cover" },
        { src: "/src/assets/hero.svg", alt: "hero" },
      ]}
    />`);
      }

      if (source.startsWith("a ")) expect(written).not.toContain("\n");
    }
  });

  it("prints static values one way, and keeps runtime values, comments, and templates as written", () => {
    const long = "x".repeat(90);
    const kept = `title={label}
  code={\`a
  b\`}
  columns={[
    1, // one
  ]}`;
    const body = openEditor(`<Gallery
  meta={{'a b':1,é:[ -2 ]}}
  data={[[1, 2], [3, 4]]}
  items={[{ tags: ['${long}'] }]}
  ${kept}
/>`);

    setProp(body.editor, body.key(named("Gallery")), "alt", "b");

    const written = body.read();

    expect(written).toBe(`<Gallery
  meta={{ "a b": 1, é: [-2] }}
  data={[
    [1, 2],
    [3, 4],
  ]}
  items={[
    {
      tags: [
        "${long}",
      ],
    },
  ]}
  ${kept}
  alt="b"
/>`);
    expect(openEditor(written).read()).toBe(written);
  });

  it("keeps empty list items and distinct list numbering when editing another block", () => {
    const source = "2.\n3. hello\n4.\n\n7) there";
    const body = openEditor(`${source}\n\nsuffix`);

    caretAfter(body, "suffix");
    type(body, "!");
    expect(body.print()).toBe(`${source}\n\nsuffix!`);
  });

  it("marks emphasis with underscores, except within a word", () => {
    const body = openEditor("Haus*tür* und *a*, ***b***");

    caretAfter(body, "Haus");
    type(body, "en");
    expect(body.print()).toBe("Hausen*tür* und _a_, _**b**_");
  });

  it.each(["[1] [[a]] ![[b]]\n\n> [!NOTE]\n\n<Badge a={1} />", "\\[a] b\n\n[a]: /a"])(
    "escapes brackets only where they would make a link in %j",
    (source) => {
      const body = openEditor(`${source}\n\nend`);

      caretAfter(body, "end");
      type(body, "!");
      expect(body.print()).toBe(`${source}\n\nend!`);
    },
  );

  it.each([
    "*Astronaut*™ → *a*, €*b* und ~~alt~~*neu*",
    "- a\n- b\n\n* c\n\n  * d\n\n  tail",
    "- one\n- <Note>\n  text\n  </Note>\n- two",
    "**a\nb _c\nd_ e**\n**f**\\\n**g**",
    "- one\n\n- <Note>\n\n  text\n\n  </Note>",
  ])("keeps what a list or symbol next to it would change in %j", (source) => {
    const body = openEditor(`${source}\n\nend`);

    caretAfter(body, "end");
    type(body, "!");
    expect(body.print()).toBe(`${source}\n\nend!`.replace("→ *a*", "→ _a_"));
  });

  it("preserves Markdown marks around inline components and images", () => {
    const source = "a **before <Badge /> and <Badge>content</Badge>** with *![alt](img.png)*";
    const body = openEditor(`${source}\n\nsuffix`);

    caretAfter(body, "suffix");
    type(body, "!");
    expect(body.print()).toBe(`${source}\n\nsuffix!`);
  });

  it("keeps what the editor cannot represent", () => {
    const source = `import a from "a"

{/* note */}

A {1 + 1} <>b</> [^1] <Unknown x={y}>c</Unknown>

[^1]: The note`;
    const body = openEditor(source);

    caretAfter(body, "A ");
    type(body, "new ");
    expect(body.print()).toBe(source.replace("A ", "A new "));
  });

  it("reads tags as text in Markdown, and tells why MDX has no reading", () => {
    const body = openEditor("I <3 {x}\n\n<!-- c -->", bodyExtensions.md);

    caretAfter(body, "I <3 {x}");
    type(body, "!");
    expect(body.print()).toBe("I <3 {x}!\n\n<!-- c -->");
    expect(openEditor("kept").load("a <3")).toBeTypeOf("string");
  });

  it("keeps code that is wrapped in the file as one", () => {
    const body = openEditor("Run `npm run\nbuild` now.\n\nend", bodyExtensions.md);

    caretAfter(body, "end");
    type(body, "!");
    expect(body.print()).toBe("Run `npm run build` now.\n\nend!");
  });

  it("opens a link it would drop as source, with the reason", () => {
    for (const source of ["[a](//b.com/c)", "[a][b]\n\n[b]: ftp://b.com"]) {
      const body = openEditor("a", bodyExtensions.md);

      expect(body.load(source)).toContain("Invalid link");
      expect(body.read()).toBe(source);
    }
  });

  it("opens Markdoc with tags as source alone", () => {
    const { mdoc } = bodyExtensions;

    expect(openEditor("a", mdoc).load("{% callout %}\n- a\n{% /callout %}")).toBeTypeOf("string");
    expect(openEditor("a", mdoc).load("- a")).toBeUndefined();
  });

  it("escapes Markdown syntax typed as literal text", () => {
    const body = openEditor("end", bodyExtensions.md);

    caretAfter(body, "end");
    type(body, " *a*");
    expect(body.print()).toBe("end \\*a\\*");
  });

  it("leaves empty lines out of the file", () => {
    const body = openEditor("a\n\nb");

    insertBlock(body.editor, () => $createTextBlock("paragraph"), body.key(text("a")));
    expect(body.editor.read(() => $getRoot().getChildrenSize())).toBe(3);
    expect(body.print()).toBe("a\n\nb");
  });

  it("holds to the formats of Markdown", () => {
    const body = openEditor("a\n\n| b |\n| - |\n| c |");

    body.editor.update(
      () => {
        const node = $getRoot().getFirstDescendant();

        if ($isTextNode(node)) node.select(0, 1);
      },
      { discrete: true },
    );
    body.editor.dispatchCommand(FORMAT_TEXT_COMMAND, "underline");
    body.editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");

    const cell = body.key(text("c"));

    body.editor.update(
      () =>
        $getNodeByKey(cell)
          ?.getParentOrThrow()
          .insertAfter($createParagraphNode().append($createTextNode("d"))),
      { discrete: true },
    );
    expect(body.print()).toBe("**a**\n\n| b   |\n| --- |\n| c d |");
  });
});

describe("components", () => {
  // MDX renders the text without a paragraph only on the line of its tags.
  it("keeps the text of a component on the line of its tags, until it is more than a line", () => {
    const source =
      '<Note title="a">Some **text**</Note>\n\n<Note>\n\nb\n\n</Note>\n\n<Gallery><Tile>c</Tile></Gallery>\n\nend';
    const body = openEditor(source);

    caretAfter(body, "end");
    type(body, "!");
    expect(body.print()).toBe(`${source}!`);

    caretAfter(body, "text");
    body.editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND);
    type(body, "more");
    expect(body.print()).toContain('<Note title="a">\n\nSome **text**\n\nmore\n\n</Note>');
  });

  it("restricts module placement by MDX node type", () => {
    const body = openEditor(
      "export const x = 1\n\n<Gallery>\n\nexport-friendly text\n\n</Gallery>\n\n<Note />",
    );
    const note = body.key(named("Note"));
    const canMove = (source: string) => {
      const key = body.key((node) => $isRawNode(node) && node.getSource() === source);

      return body.editor.read(() =>
        $canMoveTo($getNodeByKeyOrThrow(key), $getNodeByKeyOrThrow(note), "inside"),
      );
    };

    expect(canMove("export const x = 1")).toBe(false);
    expect(canMove("export-friendly text")).toBe(true);
  });

  it("takes only the components of its definition, and moves the rest out", () => {
    const body = openEditor("a\n\n<Gallery>\n  <Tile />\n</Gallery>\n\n<Figure />");
    const tile = body.key(named("Tile"));

    moveBlock(body.editor, body.key(named("Figure")), tile, "after");
    moveBlock(body.editor, tile, body.key(named("Figure")), "after");
    expect(body.print()).toBe("a\n\n<Gallery>\n  <Tile />\n</Gallery>\n\n<Figure />");

    body.editor.update(
      () => $getNodeByKey(tile)?.insertAfter($createParagraphNode().append($createTextNode("b"))),
      { discrete: true },
    );
    expect(body.print()).toBe("a\n\n<Gallery>\n  <Tile />\n</Gallery>\n\nb\n\n<Figure />");
  });

  it("is not pasted where it may not go", () => {
    const source = "<Gallery>\n  <Tile />\n\n  <Tile />\n</Gallery>\n\na";
    const body = openEditor(source);
    const gallery = body.key(named("Gallery"));

    body.editor.update(
      () => {
        const selection = $createRangeSelection();

        selection.anchor.set(gallery, 0, "element");
        selection.focus.set(gallery, 2, "element");

        const { nodes } = $generateJSONFromSelectedNodes(body.editor, selection);

        expect(nodes).toHaveLength(2);
        $insertGeneratedNodes(
          body.editor,
          $generateNodesFromSerializedNodes(nodes),
          $getRoot().selectEnd(),
        );
      },
      { discrete: true },
    );
    expect(body.print()).toBe(source);
  });

  it("is left with a second line break, and deleted only once it is selected", async () => {
    const body = openEditor("<Note>\n  a\n</Note>");

    caretAfter(body, "a");
    body.editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    body.editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    type(body, "b");
    expect(body.print()).toBe("<Note>\n\na\n\n</Note>\n\nb");

    body.editor.update(() => $getRoot().getLastDescendant()?.selectStart(), { discrete: true });
    body.editor.dispatchCommand(
      KEY_BACKSPACE_COMMAND,
      new Event("keydown", { cancelable: true }) as KeyboardEvent,
    );
    await settle();
    expect(body.editor.read(() => $isNodeSelection($getSelection()))).toBe(true);
    expect(body.print()).toBe("<Note>\n\na\n\n</Note>\n\nb");
  });

  it("is pasted as a block of its own where it is copied as a whole", async () => {
    const body = openEditor("a\n\n## b");
    const heading = body.key($isHeadingNode);
    const json = body.editor.read(() =>
      $exportMimeTypeFromSelection(BLOCKS_TYPE, $selectionOf([$getNodeByKeyOrThrow(heading)])),
    );
    const clipboardData = { getData: (type: string) => (type === BLOCKS_TYPE ? json : "") };

    caretAfter(body, "a");
    body.editor.dispatchCommand(PASTE_COMMAND, eventOf({ clipboardData }) as ClipboardEvent);
    await settle();
    expect(body.print()).toBe("a\n\n## b\n\n## b");
  });

  it("is pasted as ordinary content where the blocks on the clipboard are no JSON", async () => {
    // The default paste of Lexical looks at the events of a browser.
    for (const name of ["DragEvent", "ClipboardEvent", "InputEvent", "KeyboardEvent"])
      vi.stubGlobal(name, class {});

    const body = openEditor("a");
    const types: readonly string[] = [];
    const clipboardData = {
      types,
      getData: (type: string): string => (type === BLOCKS_TYPE ? "{" : ""),
    };

    caretAfter(body, "a");
    body.editor.dispatchCommand(PASTE_COMMAND, eventOf({ clipboardData }) as ClipboardEvent);
    await settle();
    expect(body.print()).toBe("a");
    vi.unstubAllGlobals();
  });

  it("gives a part of its line as text, which takes the block it is pasted in", () => {
    const body = openEditor("a\n\n## b c");
    const heading = body.key(text("b c"));
    const copy = (end: number) =>
      body.editor.update(
        () => {
          const node = $getNodeByKey(heading);
          const selection = $isTextNode(node) ? node.select(0, end) : null;
          const json = $exportMimeTypeFromSelection("application/x-lexical-editor", selection);

          $getRoot().getFirstChildOrThrow().selectStart();
          $insertGeneratedNodes(
            body.editor,
            $generateNodesFromSerializedNodes(JSON.parse(json ?? "").nodes),
            $getSelection()!,
          );
        },
        { discrete: true },
      );

    copy(1);
    expect(body.print()).toBe("ba\n\n## b c");
    copy(3);
    expect(body.print()).toBe("## b cba\n\n## b c");
  });

  it("is not pasted into Markdown, which has no components", async () => {
    const copied = openEditor("> <Note>\n>   a\n> </Note>");
    const quote = copied.key($isQuoteNode);
    const json = copied.editor.read(() =>
      $exportMimeTypeFromSelection(BLOCKS_TYPE, $selectionOf([$getNodeByKeyOrThrow(quote)])),
    );
    const clipboardData = { getData: (type: string) => (type === BLOCKS_TYPE ? json : "") };
    const body = openEditor("a", bodyExtensions.md);

    caretAfter(body, "a");

    const before = body.editor.getEditorState();

    body.editor.dispatchCommand(PASTE_COMMAND, eventOf({ clipboardData }) as ClipboardEvent);
    await settle();
    expect(body.print()).toBe("a");
    expect(body.editor.getEditorState()).toBe(before);
  });

  it("goes into a line of text where it is an inline one", () => {
    const body = openEditor("a");

    caretAfter(body, "a");
    insertBlock(body.editor, () => $createComponent("Badge", components.Badge!));
    expect(body.print()).toBe("a<Badge />");
  });

  it("is followed by what is typed, in its line or below", async () => {
    const body = openEditor("a");
    const typeKey = async (data: string) => {
      const event = eventOf({ inputType: "insertText", data }) as InputEvent;

      body.editor.dispatchCommand(BEFORE_INPUT_COMMAND, event);
      await settle();
    };

    caretAfter(body, "a");
    insertBlock(body.editor, () => $createComponent("Badge", components.Badge!));
    await typeKey("b");
    insertBlock(body.editor, () => $createImageNode({ src: "c" }));
    await typeKey("d");
    expect(body.print()).toBe("a<Badge />b![](c)\n\nd");
  });
});

describe("typing", () => {
  it("leaves undo to the history with a block selected", () => {
    const body = openEditor("![](a)");
    const event = eventOf({ inputType: "historyUndo" }) as InputEvent;

    body.editor.update(() => $selectNode($getNodeByKeyOrThrow(body.key($isImageNode))), {
      discrete: true,
    });

    const undone = vi.fn(() => true);

    body.editor.registerCommand(UNDO_COMMAND, undone, COMMAND_PRIORITY_CRITICAL);
    body.editor.dispatchCommand(BEFORE_INPUT_COMMAND, event);
    expect(undone).toHaveBeenCalled();
  });

  it("starts a line beside an image that is alone on its own", async () => {
    const body = openEditor("![](a)");
    const image = body.key($isImageNode);

    for (const [side, data] of [
      ["selectPrevious", "b"],
      ["selectNext", "c"],
    ] as const) {
      body.editor.update(() => $getNodeByKey(image)?.[side](), { discrete: true });
      body.editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, data);
      await settle();
    }

    expect(body.print()).toBe("b\n\n![](a)\n\nc");
  });

  it("keeps a cell one line, and adds a row after the last", async () => {
    const body = openEditor("| a |\n| - |\n| b |");

    caretAfter(body, "b");
    body.editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    type(body, "c");
    body.editor.dispatchCommand(KEY_TAB_COMMAND, eventOf({ shiftKey: false }) as KeyboardEvent);
    await settle();
    expect(body.print()).toBe("| a   |\n| --- |\n| b c |\n|     |");
  });

  it("reads shortcuts next to what is no MDX", async () => {
    const body = openEditor("a");

    caretAfter(body, "a");
    for (const char of " <x> {*b*") type(body, char);
    await settle();
    expect(body.print()).toBe("a \\<x> \\{_b_");
  });
});

describe("moving blocks", () => {
  it("removes the line of an inline component alone on it, and returns the key of an insert", () => {
    const { editor, key, read } = openEditor("a\n\n<Badge />\n\nb");

    removeBlock(editor, key(named("Badge")));
    expect(read()).toBe("a\n\nb");
    expect(editor.read(() => $getRoot().getChildrenSize())).toBe(2);

    const image = insertBlock(editor, () => $createImageNode({ src: "c" }));

    expect(image && editor.read(() => $isImageNode($getNodeByKey(image)))).toBe(true);
  });

  it("writes Markdown within components at the margin", () => {
    const source = "<Note>\n\n<Note>\n\na\n\n</Note>\n\n</Note>\n\n```js\na\n\n  b\n```";
    const { editor, key, read } = openEditor(source);

    moveBlock(editor, key($isCodeNode), key(text("a")), "after");
    expect(read()).toBe("<Note>\n\n<Note>\n\na\n\n```js\na\n\n  b\n```\n\n</Note>\n\n</Note>");

    undo();
    expect(read()).toBe(source);
  });

  it("leaves a place for text where the last block goes, and takes one there", () => {
    const source = "<Note>\n  <Figure />\n</Note>\n\n<Gallery />\n\n> <Tile />";
    const { editor, key, read } = openEditor(source);
    const note = key(named("Note"));
    const figure = key(named("Figure"));
    const gallery = key(named("Gallery"));
    const tile = key(named("Tile"));
    const quote = key($isQuoteNode);
    const canMove = (from: string, to: string) =>
      editor.read(() => $canMoveTo($getNodeByKeyOrThrow(from), $getNodeByKeyOrThrow(to), "inside"));
    const sizeOf = (parent: string) =>
      editor.read(() => {
        const node = $getNodeByKey(parent);

        return $isElementNode(node) ? node.getChildrenSize() : undefined;
      });

    expect([canMove(tile, gallery), canMove(figure, gallery), canMove(note, note)]).toEqual([
      true,
      false,
      false,
    ]);

    moveBlock(editor, figure, note, "before");
    moveBlock(editor, tile, gallery, "inside");
    expect([note, quote, gallery].map(sizeOf)).toEqual([1, 1, 1]);
    expect(key(named("Figure"))).toBe(figure);

    moveBlock(editor, figure, note, "inside");
    expect(sizeOf(note)).toBe(1);
    expect(read()).toContain("<Note>\n  <Figure />\n</Note>\n\n<Gallery>\n  <Tile />\n</Gallery>");

    for (const block of [note, gallery, quote]) removeBlock(editor, block);

    expect(sizeOf("root")).toBe(1);
  });
});

it("turns text blocks into others, but none that would lose content", () => {
  const body = openEditor("- a\n  - **b**\n\n> <Note />");
  const [list = "", quote = ""] = body.editor.read(() => $getRoot().getChildrenKeys());

  turnInto(body.editor, "code", quote);
  expect(body.print()).toBe("- a\n  - **b**\n\n> <Note />");

  turnInto(body.editor, "number", list);
  expect(body.print()).toBe("1. a\n   1. **b**\n\n> <Note />");

  turnInto(body.editor, "h2", list);
  expect(body.print()).toBe("## a\n\n## **b**\n\n> <Note />");
});

it("outlines the blocks with the components in them, and describes only what changed again", () => {
  const body = openEditor(GALLERY);
  const $outline = createOutline();
  const labels = (blocks: readonly BlockInfo[]): unknown[] =>
    blocks.map(({ label, children }) => (children.length ? [label, labels(children)] : label));
  const before = body.editor.read(() => $outline(() => true));

  expect(labels(before)).toEqual([
    "Title",
    ["Gallery", ["Tile", "Tile"]],
    ["Note", ["one", "Figure"]],
  ]);

  removeBlock(body.editor, body.key(named("Figure")));

  const after = body.editor.read(() => $outline(() => true));

  expect(labels(after)[2]).toEqual(["Note", ["one"]]);
  expect(after[1]).toBe(before[1]);
});

it("has one history of the body and the forms", async () => {
  resetForms();
  openForm("a", { values: { title: "a" }, shape: {} });

  const body = openEditor('<Figure src="a" />\n\ntext');
  const state = () => [getForm("a")?.values.title, body.read().split("\n")[0]];

  setProp(body.editor, body.key(named("Figure")), "src", "ab");
  setProp(body.editor, body.key(named("Figure")), "src", "abc");
  setField("a", "title", "b");
  setProp(body.editor, body.key(named("Figure")), "alt", "c");
  expect(state()).toEqual(["b", '<Figure src="abc" alt="c" />']);

  undo();
  await settle();
  expect(state()).toEqual(["b", '<Figure src="abc" />']);

  undo();
  undo();
  await settle();
  expect(state()).toEqual(["a", '<Figure src="a" />']);
  expect(usePageStore.getState().bodyDirty).toBe(false);

  redo();
  redo();
  await settle();
  expect(state()).toEqual(["b", '<Figure src="abc" />']);
});

describe("rich-text fields", () => {
  it("opens a list the visual editor cannot represent as editable source", () => {
    const field = openEditor("one", fieldExtensions.block);
    const source = "- a\n  - b\n\n  c";

    expect(field.load(source)).toBeTypeOf("string");
    expect(field.save().value).toBe(source);
  });

  it("keeps an inline field one line of text with the formats a field has", () => {
    const field = openEditor("**a** [b](/c)", fieldExtensions.inline);

    caretAfter(field, "b");
    field.editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    type(field, "d");
    field.editor.update(
      () => {
        const struck = $createTextNode("e").toggleFormat("strikethrough").setStyle("color: red");

        $getRoot().append($createParagraphNode().append(struck));
      },
      { discrete: true },
    );
    expect(field.print()).toBe("**a** [b](/c)\\\nd\\\ne");
  });

  it("refuses what the field does not take", () => {
    const refused = (source: string, mode: keyof typeof fieldExtensions) =>
      openEditor("", fieldExtensions[mode]).load(source) !== undefined;

    expect(refused("# a", "inline")).toBe(true);
    expect(refused("[a](javascript:b)", "inline")).toBe(true);
    expect(refused("```\na\n```", "block")).toBe(true);
    expect(refused("# a\n\n- b\n\n> c", "block")).toBe(false);
  });
});
