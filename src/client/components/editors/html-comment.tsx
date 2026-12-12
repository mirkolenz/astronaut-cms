import type { ReactNode } from "react";
import type { Html } from "mdast";
import {
  $isRootOrShadowRoot,
  DecoratorNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import {
  addExportVisitor$,
  addImportVisitor$,
  addLexicalNode$,
  realmPlugin,
  type LexicalExportVisitor,
  type MdastImportVisitor,
} from "@mdxeditor/editor";
import { isComment } from "@/shared/html-comments";

type SerializedHtmlComment = Spread<{ value: string; inline: boolean }, SerializedLexicalNode>;

/**
 * A raw HTML comment of a Markdown body, such as `<!-- more -->`. It shows as
 * it is written and is written back unchanged, and the source view edits it.
 */
class HtmlCommentNode extends DecoratorNode<ReactNode> {
  __value: string;
  __inline: boolean;

  static override getType(): string {
    return "cms-html-comment";
  }

  static override clone(node: HtmlCommentNode): HtmlCommentNode {
    return new HtmlCommentNode(node.__value, node.__inline, node.__key);
  }

  static override importJSON({ value, inline }: SerializedHtmlComment): HtmlCommentNode {
    return new HtmlCommentNode(value, inline);
  }

  constructor(value: string, inline: boolean, key?: NodeKey) {
    super(key);
    this.__value = value;
    this.__inline = inline;
  }

  override exportJSON(): SerializedHtmlComment {
    return { ...super.exportJSON(), value: this.__value, inline: this.__inline };
  }

  override createDOM(): HTMLElement {
    return document.createElement(this.__inline ? "span" : "div");
  }

  override updateDOM(): false {
    return false;
  }

  override isInline(): boolean {
    return this.__inline;
  }

  override getTextContent(): string {
    return this.__value;
  }

  override decorate(): ReactNode {
    return <code className="text-muted-foreground">{this.__value}</code>;
  }
}

// Raw HTML that is one comment and nothing else, as the body validation admits it.
const importVisitor: MdastImportVisitor<Html> = {
  testNode: (node) => node.type === "html" && isComment(node.value),
  visitNode: ({ mdastNode, lexicalParent, actions }) =>
    actions.addAndStepInto(
      new HtmlCommentNode(mdastNode.value, !$isRootOrShadowRoot(lexicalParent)),
    ),
};

const exportVisitor: LexicalExportVisitor<HtmlCommentNode, Html> = {
  testLexicalNode: (node) => node instanceof HtmlCommentNode,
  visitLexicalNode: ({ lexicalNode, mdastParent, actions }) => {
    actions.appendToParent(mdastParent, { type: "html", value: lexicalNode.__value });
  },
};

/** Keeps the HTML comments of a Markdown body, which MDXEditor would otherwise refuse to load. */
export const htmlCommentPlugin = realmPlugin({
  init: (realm) =>
    realm.pubIn({
      [addLexicalNode$]: HtmlCommentNode,
      [addImportVisitor$]: importVisitor,
      [addExportVisitor$]: exportVisitor,
    }),
});
