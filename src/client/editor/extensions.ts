/** What the editors are made of: a body, and a rich-text field of one line or of blocks. */
import i18n from "i18next";
import { ClipboardDOMImportExtension } from "@lexical/clipboard";
import { CodeNode } from "@lexical/code-core";
import { CodeShikiExtension, ShikiTokenizer } from "@lexical/code-shiki";
import {
  ClickAfterLastBlockExtension,
  HorizontalRuleNode,
  NodeSelectionDataSelectedExtension,
  SelectBlockExtension,
} from "@lexical/extension";
import { HistoryExtension } from "@lexical/history";
import { $isLinkNode, LinkExtension, LinkNode } from "@lexical/link";
import { $isListItemNode, CheckListExtension, ListNode } from "@lexical/list";
import { MdastShortcutsExtension } from "@lexical/mdast";
import { $isHeadingNode, $isQuoteNode, HeadingNode, RichTextExtension } from "@lexical/rich-text";
import {
  $insertTableRowAtNode,
  $isTableCellNode,
  $isTableRowNode,
  TableCellHeaderStates,
  TableCellNode,
  TableExtension,
  TableNode,
} from "@lexical/table";
import { $dfs, $isAtEndOfNode, $isAtStartOfNode, $unwrapNode } from "@lexical/utils";
import {
  $addUpdateTag,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $findMatchingParent,
  $getNearestNodeFromDOMNode,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $onUpdate,
  BEFORE_INPUT_COMMAND,
  CLICK_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_EDITOR,
  COMMAND_PRIORITY_LOW,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  INDENT_CONTENT_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  LineBreakNode,
  OUTDENT_CONTENT_COMMAND,
  ParagraphNode,
  REDO_COMMAND,
  RootNode,
  SKIP_DOM_SELECTION_TAG,
  TEXT_TYPE_TO_FORMAT,
  TextNode,
  UNDO_COMMAND,
  configExtension,
  defineExtension,
  isHTMLElement,
  mergeRegister,
  registerEventListener,
  type AnyLexicalExtension,
  type DOMExportOutput,
  type LexicalEditor,
  type LexicalNode,
  type TextFormatType,
} from "lexical";
import type { RichTextMode } from "@/shared/field-schema";
import { isAddress, isAllowedLink, linkError } from "@/shared/links";
import { descendants } from "@/shared/markdown-images";
import { parseRichText } from "@/shared/rich-text";
import { $isEmptyLine, $isObject, $mergeLines, $selectNode } from "@/client/editor/blocks";
import { ClipboardExtension } from "@/client/editor/clipboard";
import {
  $hardenBreak,
  $parseMarkdown,
  BodyMarkdownExtensions,
  FieldMarkdownExtensions,
  hasUnsupportedLists,
  type BodyFormat,
} from "@/client/editor/markdown";
import { MarkdownSourceExtension } from "@/client/editor/markdown-source";
import {
  $isComponentNode,
  $structuredChildren,
  ComponentBlockNode,
  ComponentInlineNode,
  ComponentLeafNode,
} from "@/client/editor/nodes/component-nodes";
import { $isImageNode, ImageNode } from "@/client/editor/nodes/image-node";
import { $isRawNode, RawNode } from "@/client/editor/nodes/raw-node";
import { $blockAround, $isWithinLine, $startLine } from "@/client/editor/placement";
import { theme } from "@/client/editor/theme";
import {
  focusInPlace,
  forgetEditor,
  pageHistory,
  registerPageHistory,
} from "@/client/lib/page-history";
import { redo, syncHistory, undo } from "@/client/stores/form-store";
import { setBodyDirty } from "@/client/stores/page-store";

// ── Shared ──────────────────────────────────────────────────────────

const FIELD_FORMATS: readonly TextFormatType[] = ["bold", "italic", "code"];
const BODY_FORMATS: readonly TextFormatType[] = [...FIELD_FORMATS, "strikethrough"];

// Markdown has no alignment or indentation of text, but that of a table's columns.
function $dropLayout(node: ParagraphNode | HeadingNode): void {
  if (node.getFormatType() && !$isTableCellNode(node.getParent())) node.setFormat("");

  if (node.getIndent() > 0) node.setIndent(0);
}

// The caret always has a place, also once the last block is gone.
function $keepLine(root: RootNode): void {
  if (!root.isEmpty()) return;

  const line = $createParagraphNode();

  root.append(line);

  if ($getSelection()) line.select();
}

// Tab indents a list, and moves the focus on everywhere else.
function $handleTab(event: KeyboardEvent, editor: LexicalEditor): boolean {
  const selection = $getSelection();

  if (
    $isRangeSelection(selection) &&
    $findMatchingParent(selection.anchor.getNode(), $isListItemNode)
  ) {
    event.preventDefault();

    return editor.dispatchCommand(
      event.shiftKey ? OUTDENT_CONTENT_COMMAND : INDENT_CONTENT_COMMAND,
      undefined,
    );
  }

  $addUpdateTag(SKIP_DOM_SELECTION_TAG);

  return true;
}

// A link is copied as it is written, where Lexical completes its address.
function $exportLink(editor: LexicalEditor, node: LexicalNode): DOMExportOutput {
  const output = node.exportDOM(editor);

  if ($isLinkNode(node) && isHTMLElement(output.element))
    output.element.setAttribute("href", node.getURL());

  return output;
}

const TextExtension = defineExtension({
  name: "cms/text",
  html: { export: new Map([[LinkNode, $exportLink]]) },
  dependencies: [
    RichTextExtension,
    ClipboardDOMImportExtension,
    configExtension(LinkExtension, { validateUrl: isAddress }),
    MdastShortcutsExtension,
  ],
  config: { formats: FIELD_FORMATS },
  register(editor, { formats }) {
    const allowed = formats.reduce((mask, format) => mask | TEXT_TYPE_TO_FORMAT[format]!, 0);

    return mergeRegister(
      editor.registerNodeTransform(TextNode, (node) => {
        const format = node.getFormat() & allowed;

        if (node.getFormat() !== format) node.setFormat(format);

        if (node.getStyle()) node.setStyle("");
      }),
      editor.registerNodeTransform(ParagraphNode, $dropLayout),
      editor.registerNodeTransform(HeadingNode, $dropLayout),
      editor.registerNodeTransform(LineBreakNode, $hardenBreak),
      editor.registerNodeTransform(LinkNode, (node) => {
        if (!isAllowedLink(node.getURL())) $unwrapNode(node);
      }),
      editor.registerNodeTransform(RootNode, $keepLine),
      editor.registerCommand(KEY_TAB_COMMAND, $handleTab, COMMAND_PRIORITY_EDITOR),
    );
  },
});

// ── Body ────────────────────────────────────────────────────────────

// GFM has a header in the first row alone.
function $placeHeader(table: TableNode): void {
  for (const [index, row] of table.getChildren().filter($isTableRowNode).entries()) {
    const header = index === 0 ? TableCellHeaderStates.ROW : TableCellHeaderStates.NO_STATUS;

    for (const cell of row.getChildren().filter($isTableCellNode))
      if (cell.getHeaderStyles() !== header) cell.setHeaderStyles(header);
  }
}

function $cellAround(): TableCellNode | null {
  const selection = $getSelection();

  return $isRangeSelection(selection)
    ? $findMatchingParent(selection.anchor.getNode(), $isTableCellNode)
    : null;
}

// A cell holds one line of text, so a new one goes on after a space.
function $stayInLine(): boolean {
  if (!$cellAround()) return false;

  $getSelection()?.insertText(" ");

  return true;
}

// Tab in the last cell adds a row, which the table then moves on to.
function $addRow({ shiftKey }: KeyboardEvent): boolean {
  const cell = $cellAround();

  if (cell && !shiftKey && !cell.getNextSibling() && !cell.getParent()?.getNextSibling())
    $insertTableRowAtNode(cell);

  return false;
}

// Enter on an empty last line of a quote or a component goes on after it, at the next place for text.
function $leaveContainer(): boolean {
  const selection = $getSelection();
  const line = $isRangeSelection(selection) ? selection.anchor.getNode() : null;

  if (!$isEmptyLine(line) || line.getNextSibling() || !line.getPreviousSibling()) return false;

  let container = line.getParent();

  if (!$isQuoteNode(container) && !(container instanceof ComponentBlockNode)) return false;

  while ($structuredChildren(container.getParent())) container = container.getParentOrThrow();

  container.insertAfter(line);
  line.select();

  return true;
}

function $handleEnter(event: KeyboardEvent | null): boolean {
  if (!$startLine()) return false;

  event?.preventDefault();

  return true;
}

/**
 * With something selected as a whole there is no caret, where the browser would
 * type at its own. Text goes on after what is part of a line, and in a new line otherwise.
 */
function $typeAfter(event: InputEvent): boolean {
  const selection = $getSelection();

  // Undo and redo are the history's, also with a block selected.
  if (!$isNodeSelection(selection) || event.inputType.startsWith("history")) return false;

  event.preventDefault();

  if (event.inputType !== "insertText" || !event.data) return true;

  const [node] = selection.getNodes();

  if (node?.isInline() && (!$isImageNode(node) || $isWithinLine(node))) node.selectNext();
  else $startLine();

  $getSelection()?.insertText(event.data);

  return true;
}

/**
 * Deleting at the edge of a line first selects the block next to it that is
 * more than text, so it takes a second key to delete that.
 */
const $selectNext =
  (next: "previous" | "next") =>
  (event: KeyboardEvent): boolean => {
    const selection = $getSelection();

    if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;

    const { anchor } = selection;
    const line = $blockAround(anchor.getNode());

    if (!$isParagraphNode(line) && !$isHeadingNode(line)) return false;

    const [isAtEdge, block] =
      next === "previous"
        ? [$isAtStartOfNode(anchor, line), line.getPreviousSibling()]
        : [$isAtEndOfNode(anchor, line), line.getNextSibling()];

    if (!isAtEdge || !$isObject(block)) return false;

    event.preventDefault();

    if (line.isEmpty()) line.remove();

    $selectNode(block);

    return true;
  };

// A click selects what has no text, and a component by its header.
function $clickedNode(target: Element): LexicalNode | null {
  const node = $getNearestNodeFromDOMNode(target);
  const isWhole =
    $isComponentNode(node) && $isElementNode(node)
      ? target.closest("[data-component-header]") !== null
      : $isComponentNode(node) || $isImageNode(node) || $isRawNode(node);

  return isWhole ? node : null;
}

// A button in a header takes the focus itself.
const isButton = (target: Element): boolean => target.closest("button") !== null;

// The browser would answer the press with a caret at the start of the body, and Firefox scrolls to it.
function keepInPlace(event: MouseEvent, editor: LexicalEditor): void {
  const { target, button } = event;

  if (button !== 0 || !(target instanceof Element) || isButton(target)) return;

  if (editor.read("latest", () => $clickedNode(target))) event.preventDefault();
}

function $selectClicked({ target }: MouseEvent, editor: LexicalEditor): boolean {
  if (!(target instanceof Element)) return false;

  const node = $clickedNode(target);

  if (!node) return false;

  $selectNode(node);

  if (!isButton(target)) $onUpdate(() => focusInPlace(editor));

  return true;
}

// The editor holds no link a visitor may not follow, so one in the file shows in the source with the reason.
function $bodyError(source: string): string | undefined {
  for (const node of descendants($parseMarkdown(source))) {
    if (node.type !== "link" && node.type !== "definition") continue;

    const message = linkError(node.url);

    if (message) return message;
  }

  return undefined;
}

const BodyExtension = defineExtension({
  name: "cms/body",
  theme,
  dependencies: [
    configExtension(TextExtension, { formats: BODY_FORMATS }),
    configExtension(MarkdownSourceExtension, { $validate: $bodyError, onDirty: setBodyDirty }),
    CheckListExtension,
    configExtension(TableExtension, { hasCellMerge: false, hasCellBackgroundColor: false }),
    // Code without a language stays so in the file. The theme is that of the build, see `bundle/shiki`.
    configExtension(CodeShikiExtension, {
      tokenizer: { ...ShikiTokenizer, defaultLanguage: null, defaultTheme: "css-variables" },
    }),
    configExtension(HistoryExtension, {
      createInitialHistoryState: () => pageHistory,
      disabled: false,
    }),
    configExtension(NodeSelectionDataSelectedExtension, {
      nodes: [CodeNode, HorizontalRuleNode, ImageNode, RawNode, TableNode],
    }),
    ClickAfterLastBlockExtension,
    SelectBlockExtension,
    ClipboardExtension,
  ],
  register: (editor) =>
    mergeRegister(
      registerPageHistory(editor, syncHistory),
      () => forgetEditor(editor),
      editor.registerRootListener((root) =>
        root
          ? registerEventListener(root, "mousedown", (event) => keepInPlace(event, editor))
          : undefined,
      ),
      // A cell holds one line of text.
      editor.registerNodeTransform(TableCellNode, (cell) =>
        $mergeLines(cell, () => $createTextNode(" ")),
      ),
      // A Markdown heading occupies one line.
      editor.registerNodeTransform(HeadingNode, (heading) => {
        for (const { node } of $dfs(heading))
          if ($isLineBreakNode(node)) node.replace($createTextNode(" "));
      }),
      editor.registerNodeTransform(TableNode, $placeHeader),
      editor.registerCommand(KEY_TAB_COMMAND, $addRow, COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(INSERT_LINE_BREAK_COMMAND, $stayInLine, COMMAND_PRIORITY_LOW),
      editor.registerCommand(
        INSERT_PARAGRAPH_COMMAND,
        () => $stayInLine() || $leaveContainer(),
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(CLICK_COMMAND, $selectClicked, COMMAND_PRIORITY_LOW),
      editor.registerCommand(BEFORE_INPUT_COMMAND, $typeAfter, COMMAND_PRIORITY_LOW),
      editor.registerCommand(
        CONTROLLED_TEXT_INSERTION_COMMAND,
        () => {
          $startLine();

          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(KEY_ENTER_COMMAND, $handleEnter, COMMAND_PRIORITY_LOW),
      editor.registerCommand(KEY_BACKSPACE_COMMAND, $selectNext("previous"), COMMAND_PRIORITY_LOW),
      editor.registerCommand(KEY_DELETE_COMMAND, $selectNext("next"), COMMAND_PRIORITY_LOW),
    ),
});

// Markdoc tags are text to Markdown, which would move and escape them.
const $markdocError = (source: string): string | undefined =>
  source.includes("{%") ? i18n.t(($) => $.editors.sourceOnly) : $bodyError(source);

/** The editor of an entry's body, by its format. */
export const bodyExtensions: Record<BodyFormat, AnyLexicalExtension> = {
  md: defineExtension({
    name: "cms/body-md",
    namespace: "cms-body-md",
    dependencies: [BodyExtension, BodyMarkdownExtensions.md],
  }),
  mdoc: defineExtension({
    name: "cms/body-mdoc",
    namespace: "cms-body-mdoc",
    dependencies: [
      BodyExtension,
      BodyMarkdownExtensions.mdoc,
      configExtension(MarkdownSourceExtension, { $validate: $markdocError }),
    ],
  }),
  mdx: defineExtension({
    name: "cms/body-mdx",
    namespace: "cms-body-mdx",
    dependencies: [
      BodyExtension,
      BodyMarkdownExtensions.mdx,
      configExtension(NodeSelectionDataSelectedExtension, {
        nodes: [ComponentBlockNode, ComponentInlineNode, ComponentLeafNode],
      }),
    ],
    register: (editor) =>
      // MDX has no plain <br>, which is what Markdown writes a break in a cell as.
      editor.registerNodeTransform(LineBreakNode, (node) => {
        if ($findMatchingParent(node, $isTableCellNode)) node.replace($createTextNode(" "));
      }),
  }),
};

// ── Fields ──────────────────────────────────────────────────────────

// A field takes what the schema reads, so the editor opens nothing it would refuse.
function fieldError(source: string, mode: RichTextMode): string | undefined {
  const payload: Parameters<typeof parseRichText>[2] = { value: source, issues: [] };

  const tree = parseRichText(source, mode, payload);

  if (tree && hasUnsupportedLists(tree)) return i18n.t(($) => $.editors.sourceOnly);

  return payload.issues[0]?.message;
}

const fieldExtension = (mode: RichTextMode) =>
  defineExtension({
    name: `cms/field-${mode}`,
    namespace: `cms-field-${mode}`,
    theme,
    dependencies: [
      TextExtension,
      ...FieldMarkdownExtensions[mode],
      configExtension(MarkdownSourceExtension, {
        $validate: (source) => fieldError(source, mode),
      }),
    ],
    register: (editor) =>
      mergeRegister(
        // The form has the history of its fields.
        editor.registerCommand(UNDO_COMMAND, undo, COMMAND_PRIORITY_LOW),
        editor.registerCommand(REDO_COMMAND, redo, COMMAND_PRIORITY_LOW),
        ...(mode === "inline"
          ? [
              editor.registerNodeTransform(RootNode, (root) =>
                $mergeLines(root, $createLineBreakNode),
              ),
              editor.registerCommand(
                INSERT_PARAGRAPH_COMMAND,
                () => editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false),
                COMMAND_PRIORITY_LOW,
              ),
            ]
          : [
              // A field has no tasks.
              editor.registerNodeTransform(ListNode, (list) => {
                if (list.getListType() === "check") list.setListType("bullet");
              }),
            ]),
      ),
  });

/** The editor of a rich-text field, by its mode. */
export const fieldExtensions: Record<RichTextMode, AnyLexicalExtension> = {
  inline: fieldExtension("inline"),
  block: fieldExtension("block"),
};
