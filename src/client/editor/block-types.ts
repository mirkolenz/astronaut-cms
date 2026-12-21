/** The kinds of text blocks, with how each looks in a menu and holds lines of text. */
import i18n from "i18next";
import {
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  List,
  ListChecks,
  ListOrdered,
  Pilcrow,
  SquareCode,
  TextQuote,
} from "lucide-react";
import { $createCodeNode, $isCodeNode } from "@lexical/code-core";
import { $createListItemNode, $createListNode, $isListNode, type ListType } from "@lexical/list";
import {
  $createHeadingNode,
  $createQuoteContainerNode,
  $isHeadingNode,
  $isQuoteNode,
} from "@lexical/rich-text";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $isParagraphNode,
  type ElementNode,
  type LexicalNode,
} from "lexical";
import type { ComponentIcon } from "@/config";

interface TextBlock {
  icon: ComponentIcon;
  label: () => string;
  /** What else it is found by in the insert menu, the same in each language. */
  keywords: string;
  /** The blocks that hold lines of text, one empty line for a new one. */
  $create: (lines: LexicalNode[][]) => ElementNode[];
}

const $paragraphs = (lines: LexicalNode[][]) =>
  lines.map((line) => $createParagraphNode().append(...line));

const heading = (level: 1 | 2 | 3 | 4 | 5 | 6, icon: ComponentIcon): TextBlock => ({
  icon,
  label: () => i18n.t(($) => $.editors.blocks.heading, { level }),
  keywords: `h${level} heading title titel`,
  $create: (lines) => lines.map((line) => $createHeadingNode(`h${level}`).append(...line)),
});

const $list = (type: ListType) => (lines: LexicalNode[][]) => [
  $createListNode(type).append(...lines.map((line) => $createListItemNode().append(...line))),
];

/** By the names Lexical has for them. */
export const TEXT_BLOCKS = {
  paragraph: {
    icon: Pilcrow,
    label: () => i18n.t(($) => $.editors.blocks.paragraph),
    keywords: "text",
    $create: $paragraphs,
  },
  h1: heading(1, Heading1),
  h2: heading(2, Heading2),
  h3: heading(3, Heading3),
  h4: heading(4, Heading4),
  h5: heading(5, Heading5),
  h6: heading(6, Heading6),
  bullet: {
    icon: List,
    label: () => i18n.t(($) => $.editors.blocks.bulletList),
    keywords: "bullet list points",
    $create: $list("bullet"),
  },
  number: {
    icon: ListOrdered,
    label: () => i18n.t(($) => $.editors.blocks.numberedList),
    keywords: "numbered ordered list",
    $create: $list("number"),
  },
  check: {
    icon: ListChecks,
    label: () => i18n.t(($) => $.editors.blocks.checkList),
    keywords: "todo task checkbox list",
    $create: $list("check"),
  },
  quote: {
    icon: TextQuote,
    label: () => i18n.t(($) => $.editors.blocks.quote),
    keywords: "quote citation",
    $create: (lines) => [$createQuoteContainerNode().append(...$paragraphs(lines))],
  },
  code: {
    icon: SquareCode,
    label: () => i18n.t(($) => $.editors.blocks.code),
    keywords: "code snippet",
    $create: (lines) => [
      $createCodeNode().append(
        ...lines.flatMap((line, index) => [
          ...(index > 0 ? [$createLineBreakNode()] : []),
          $createTextNode(line.map((node) => node.getTextContent()).join("")),
        ]),
      ),
    ],
  },
} satisfies Record<string, TextBlock>;

export type TextBlockType = keyof typeof TEXT_BLOCKS;

export const TEXT_BLOCK_TYPES = Object.keys(TEXT_BLOCKS).filter(
  (type): type is TextBlockType => type in TEXT_BLOCKS,
);

/** Those of the insert menu, where the headings hardly used would be in the way. */
export const INSERT_BLOCK_TYPES = TEXT_BLOCK_TYPES.filter(
  (type) => type !== "h4" && type !== "h5" && type !== "h6",
);

/** What kind of text block a node is, or `undefined` for any other. */
export function $textBlockType(node: LexicalNode): TextBlockType | undefined {
  if ($isParagraphNode(node)) return "paragraph";
  if ($isHeadingNode(node)) return node.getTag();
  if ($isListNode(node)) return node.getListType();
  if ($isQuoteNode(node)) return "quote";

  return $isCodeNode(node) ? "code" : undefined;
}
