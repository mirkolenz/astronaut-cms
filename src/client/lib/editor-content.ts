/**
 * Content moving in and out of the body editor as MDX. It is read, written and
 * inserted with the editor's own parser, serializer and import visitors, so a
 * copy reads back exactly as the file would.
 */
import i18n from "i18next";
import type { Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown, type Unsafe } from "mdast-util-to-markdown";
import {
  $insertNodes,
  $isDecoratorNode,
  $isElementNode,
  type DecoratorNode,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import {
  Cell,
  activeEditor$,
  codeBlockEditorDescriptors$,
  defaultCodeBlockLanguage$,
  directiveDescriptors$,
  importMdastTreeToLexical,
  importVisitors$,
  jsxComponentDescriptors$,
  jsxKindMismatchPolicy$,
  mdastExtensions$,
  openNewImageDialog$,
  syntaxExtensions$,
  toMarkdownExtensions$,
  toMarkdownOptions$,
  type ImportPoint,
  type Realm,
} from "@mdxeditor/editor";
import { components } from "virtual:astronaut-cms/user-config";
import type { ClientComponentDef } from "@/internal/user-config";
import { findComponent } from "@/shared/component-lookup";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { asBlockContent, misplacedComponents } from "@/client/lib/component-tree";
import { isJsxElement, type JsxChild } from "@/shared/mdx-attributes";
import { uniqueName } from "@/shared/paths";
import {
  asRecord,
  itemField,
  type CollectionField,
  type CollectionItem,
} from "@/client/lib/field-values";
import { $moveToEmptyLine, $selectInsertPoint } from "@/client/lib/empty-lines";
import { claimHistory } from "@/client/lib/page-history";
import { toastError } from "@/client/components/toast";

// MDXEditor exports the extensions it reads and writes markdown with, but its
// declarations leave them out as internal. The names are MDXEditor's own.
declare module "@mdxeditor/editor" {
  export const mdastExtensions$: ReturnType<typeof Cell<MdastExtensions>>;
  export const toMarkdownExtensions$: ReturnType<typeof Cell<ToMarkdownOptions[]>>;
  export const toMarkdownOptions$: ReturnType<typeof Cell<ToMarkdownOptions>>;
}

/**
 * MDX reads a paragraph that starts with `import ` or `export ` as code, so
 * its first letter is written as a character reference, which reads as text.
 */
export const ESM_ESCAPES: Unsafe[] = [
  { character: "i", atBreak: true, after: "mport " },
  { character: "e", atBreak: true, after: "xport " },
];

export function parseMdx(realm: Realm, text: string): Root {
  return fromMarkdown(text, {
    extensions: realm.getValue(syntaxExtensions$),
    mdastExtensions: realm.getValue(mdastExtensions$),
  });
}

export function toMdx(realm: Realm, nodes: RootContent[]): string {
  return toMarkdown(
    { type: "root", children: nodes },
    { extensions: realm.getValue(toMarkdownExtensions$), ...realm.getValue(toMarkdownOptions$) },
  ).trim();
}

/** Whether an editor holds a line of text, which takes neither blocks nor block components. */
export function isInlineEditor(editor: LexicalEditor): boolean {
  return editor.getRootElement()?.closest(".cms-inline-slot, td, th") != null;
}

export const inlineComponents = Object.fromEntries(
  Object.entries(components).filter(([, def]) => def.kind === "text"),
);

// MDXEditor focuses a component, code block or table through the editor it renders.
function isSelectable(
  node: DecoratorNode<unknown>,
): node is DecoratorNode<unknown> & { select: () => void } {
  return "select" in node && typeof node.select === "function";
}

function $lastDecorator(nodes: LexicalNode[]): DecoratorNode<unknown> | undefined {
  for (const node of nodes.toReversed()) {
    const found = $isElementNode(node) ? $lastDecorator(node.getChildren()) : node;

    if ($isDecoratorNode(found)) return found;
  }

  return undefined;
}

/**
 * Inserts content at the caret of an editor and moves the focus into it. With
 * `atCaret`, it goes right where the caret is, as a paste does, and on a line
 * of its own otherwise.
 */
export function insertContent(
  realm: Realm,
  editor: LexicalEditor,
  nodes: RootContent[],
  { atCaret = false } = {},
): void {
  let focus: DecoratorNode<unknown> | undefined;

  claimHistory(editor);
  editor.update(
    () => {
      if (atCaret) $selectInsertPoint();
      else $moveToEmptyLine();

      const inserted: LexicalNode[] = [];
      const point: ImportPoint = { append: (node) => inserted.push(node), getType: () => "root" };

      importMdastTreeToLexical({
        root: point,
        mdastRoot: { type: "root", children: nodes },
        visitors: realm.getValue(importVisitors$),
        jsxComponentDescriptors: realm.getValue(jsxComponentDescriptors$),
        jsxKindMismatchPolicy: realm.getValue(jsxKindMismatchPolicy$),
        directiveDescriptors: realm.getValue(directiveDescriptors$),
        codeBlockEditorDescriptors: realm.getValue(codeBlockEditorDescriptors$),
        defaultCodeBlockLanguage: realm.getValue(defaultCodeBlockLanguage$),
      });

      focus = $lastDecorator(inserted);

      if (inserted.length > 0) $insertNodes(inserted);
    },
    { discrete: true },
  );

  if (focus && isSelectable(focus)) {
    // Only once its editor has rendered.
    const node = focus;

    setTimeout(() => node.select());
  } else {
    editor.focus();
  }
}

/** Opens MDXEditor's image dialog, which inserts the image on an empty line at the caret. */
export function insertImage(realm: Realm, editor: LexicalEditor): void {
  claimHistory(editor);
  editor.update($moveToEmptyLine, { discrete: true });
  realm.pub(activeEditor$, editor);
  realm.pub(openNewImageDialog$);
}

// ── Pasting ─────────────────────────────────────────────────────────

/**
 * Parses pasted MDX for a place that takes the `allowed` components, and `fit`
 * turns it into the content that goes there. Otherwise the user learns why it
 * does not go there.
 */
function pastedContent<T>(
  realm: Realm,
  text: string,
  allowed: Record<string, ClientComponentDef>,
  fit: (nodes: RootContent[]) => T[] | undefined,
): T[] | undefined {
  let nodes: RootContent[];

  try {
    // A body imports nothing, since the site maps every component by name.
    nodes = parseMdx(realm, text).children.filter((node) => node.type !== "mdxjsEsm");
  } catch {
    toastError(i18n.t(($) => $.editors.pasteInvalid));

    return undefined;
  }

  const misplaced = misplacedComponents(nodes, allowed, components);

  if (misplaced.length > 0) {
    const names = [
      ...new Set(misplaced.map((name) => findComponent(name, components)?.label ?? name)),
    ];

    toastError(i18n.t(($) => $.editors.pasteMisplaced, { names: names.join(", ") }));

    return undefined;
  }

  const content = fit(nodes);

  if (!content) toastError(i18n.t(($) => $.editors.pasteUnfit));

  return content;
}

// An inline component copied on its own reads back as a block, so it goes back into a line of text.
function inlined(node: RootContent): RootContent {
  if (
    node.type !== "mdxJsxFlowElement" ||
    !node.name ||
    !Object.hasOwn(inlineComponents, node.name)
  )
    return node;

  const children = node.children.flatMap((child) =>
    child.type === "paragraph" ? child.children : [],
  );

  return asBlockContent({ ...node, type: "mdxJsxTextElement", children });
}

/** Pastes MDX into text, where only a line of text goes into an inline editor. */
export function pasteText(realm: Realm, editor: LexicalEditor, text: string): void {
  const inline = isInlineEditor(editor);
  const nodes = pastedContent(realm, text, inline ? inlineComponents : components, (parsed) => {
    const content = parsed.map(inlined);

    return !inline || (content.length === 1 && content[0]?.type === "paragraph")
      ? content
      : undefined;
  });

  if (nodes && nodes.length > 0) insertContent(realm, editor, nodes, { atCaret: true });
}

/** Pasted MDX as structured children, which must all be components the parent takes. */
export function pastedChildren(
  realm: Realm,
  text: string,
  childDefs: Record<string, ClientComponentDef>,
): JsxChild[] | undefined {
  return pastedContent(realm, text, childDefs, (nodes) => {
    const children = nodes.filter(isJsxElement);

    return children.length === nodes.length ? children : undefined;
  });
}

/** The items pasted into a collection, as the JSON of one item or of several, which must all fit it. */
export function pastedItems(
  collection: CollectionField,
  items: readonly CollectionItem[],
  text: string,
): CollectionItem[] | undefined {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    toastError(i18n.t(($) => $.editors.pasteInvalid));

    return undefined;
  }

  const item = fieldSchemaToZod(itemField(collection));
  const fits = (candidate: unknown) => item.safeParse(candidate).success;
  const pasted: CollectionItem[] = [];

  if (collection.type === "array") {
    const entries = fits(value) || !Array.isArray(value) ? [value] : value;

    for (const entry of entries) pasted.push([items.length + pasted.length, entry]);
  } else {
    const taken = new Set(items.map(([key]) => key));

    for (const [name, entry] of Object.entries(asRecord(value))) {
      const key = uniqueName(name, (candidate) => taken.has(candidate));

      taken.add(key);
      pasted.push([key, entry]);
    }
  }

  if (pasted.length === 0 || !pasted.every(([, entry]) => fits(entry))) {
    toastError(i18n.t(($) => $.editors.pasteUnfit));

    return undefined;
  }

  return pasted;
}

/** Whether pasted text starts with a component, which then is inserted as one. */
export function isComponentMdx(realm: Realm, text: string): boolean {
  try {
    const first = parseMdx(realm, text).children[0];

    return (
      !!first && isJsxElement(first) && !!first.name && !!findComponent(first.name, components)
    );
  } catch {
    return false;
  }
}

// The browser may deny access to the clipboard, which the user learns of.
async function withClipboard<T>(use: (clipboard: Clipboard) => Promise<T>): Promise<T | undefined> {
  try {
    return await use(navigator.clipboard);
  } catch {
    toastError(i18n.t(($) => $.editors.clipboardDenied));

    return undefined;
  }
}

/** Pastes the clipboard's text by `paste`, which an empty clipboard leaves out. */
export async function pasteClipboard<T>(paste: (text: string) => T): Promise<T | undefined> {
  const text = await withClipboard((clipboard) => clipboard.readText());

  return text?.trim() ? paste(text) : undefined;
}

/** Writes text to the clipboard, and tells whether it did. */
export const writeClipboard = async (text: string): Promise<boolean> =>
  (await withClipboard((clipboard) => clipboard.writeText(text).then(() => true))) ?? false;
