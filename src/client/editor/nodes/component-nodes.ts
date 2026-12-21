/**
 * The components of an MDX body. One with content is an element whose children
 * are its MDX children, a block of its own or within a line of text. One
 * without is a decorator. All keep the name and the attributes of the file, so
 * an attribute nobody edits keeps its text.
 */
import { z } from "astro/zod";
import {
  $create,
  $createParagraphNode,
  $getDocument,
  $getState,
  $isParagraphNode,
  $setState,
  DecoratorNode,
  ElementNode,
  booleanValue,
  createState,
  isHTMLElement,
  setDOMUnmanaged,
  type DOMExportOutput,
  type ElementDOMSlot,
  type LexicalNode,
} from "lexical";
import { components } from "virtual:astronaut-cms/user-config";
import type { ClientComponentDef } from "@/internal/user-config";
import { findComponent } from "@/shared/component-lookup";
import { $isRawNode } from "@/client/editor/nodes/raw-node";
import type { Component } from "@/client/lib/component-tree";

const inlineState = createState("inline", { parse: booleanValue() });

const componentSchema = z.object({
  name: z.string().nullable(),
  attributes: z.array(
    z.union([
      z.object({ type: z.literal("mdxJsxExpressionAttribute"), value: z.string() }),
      z.object({
        type: z.literal("mdxJsxAttribute"),
        name: z.string(),
        value: z
          .union([
            z.string(),
            z.object({ type: z.literal("mdxJsxAttributeValueExpression"), value: z.string() }),
          ])
          .nullish(),
      }),
    ]),
  ),
});

const componentState = createState("component", {
  // An mdast element parses too, which leaves its positions and syntax trees out.
  parse: (value): Component =>
    componentSchema.safeParse(value).data ?? { name: null, attributes: [] },
});

const component = { stateConfig: componentState, flat: true } as const;

/** A component whose content is blocks, or the components its definition takes. */
export class ComponentBlockNode extends ElementNode {
  override $config() {
    return this.config("component-block", {
      extends: ElementNode,
      stateConfigs: [component],
      $transform: $fitContent,
    });
  }

  override createDOM(): HTMLElement {
    const dom = createHostDOM("div");

    this.updateDOM(this, dom);

    return dom;
  }

  override updateDOM(_: unknown, dom: HTMLElement): false {
    contentOf(dom).dataset.componentContent = $contentKind(this);

    return false;
  }

  override exportDOM(): DOMExportOutput {
    return { element: $getDocument().createElement("div") };
  }

  override getDOMSlot(dom: HTMLElement): ElementDOMSlot<HTMLElement> {
    return super.getDOMSlot(contentOf(dom));
  }

  override isShadowRoot(): true {
    return true;
  }

  override canIndent(): false {
    return false;
  }
}

/** A component within a line of text, which goes with the last of its text, as a link does. */
export class ComponentInlineNode extends ElementNode {
  override $config() {
    return this.config("component-inline", { extends: ElementNode, stateConfigs: [component] });
  }

  override createDOM(): HTMLElement {
    return createHostDOM("span");
  }

  override updateDOM(): false {
    return false;
  }

  override exportDOM(): DOMExportOutput {
    return { element: $getDocument().createElement("span") };
  }

  override getDOMSlot(dom: HTMLElement): ElementDOMSlot<HTMLElement> {
    return super.getDOMSlot(contentOf(dom));
  }

  override isInline(): true {
    return true;
  }

  override canBeEmpty(): false {
    return false;
  }

  override canInsertTextBefore(): false {
    return false;
  }

  override canInsertTextAfter(): false {
    return false;
  }
}

/** A component without content, a block or within a line of text. */
export class ComponentLeafNode extends DecoratorNode<null> {
  override $config() {
    return this.config("component-leaf", {
      extends: DecoratorNode,
      stateConfigs: [component, { stateConfig: inlineState, flat: true }],
    });
  }

  override createDOM(): HTMLElement {
    const dom = $getDocument().createElement(this.isInline() ? "span" : "div");

    dom.dataset.component = "leaf";

    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override exportDOM(): DOMExportOutput {
    return { element: null };
  }

  override isInline(): boolean {
    return $getState(this, inlineState);
  }

  // See ComponentHeaders, which renders into its element.
  override decorate(): null {
    return null;
  }
}

export type ComponentNode = ComponentBlockNode | ComponentInlineNode | ComponentLeafNode;

export const $isComponentNode = (node: LexicalNode | null | undefined): node is ComponentNode =>
  node instanceof ComponentBlockNode ||
  node instanceof ComponentInlineNode ||
  node instanceof ComponentLeafNode;

/**
 * An empty component of the kind its definition and place ask for. An unknown
 * one has content if it comes `withContent`.
 */
export function $createComponentNode(
  element: Component,
  { inline = false, withContent = false } = {},
): ComponentNode {
  const value = componentState.parse(element);
  const hasContent = withContent || (!inline && definitionOf(value)?.children !== undefined);

  const node = !hasContent
    ? $setState($create(ComponentLeafNode), inlineState, inline)
    : inline
      ? $create(ComponentInlineNode)
      : $create(ComponentBlockNode);

  return $setComponent(node, value);
}

export const $getComponent = (node: ComponentNode): Component => $getState(node, componentState);

export const $setComponent = (node: ComponentNode, value: Component): ComponentNode =>
  $setState(node, componentState, value);

export const definitionOf = ({ name }: Component): ClientComponentDef | undefined =>
  name === null ? undefined : findComponent(name, components);

/** The components a component consists of, where it takes those alone. */
export function $structuredChildren(
  node: LexicalNode | null,
): Record<string, ClientComponentDef> | undefined {
  const children = $isComponentNode(node) ? definitionOf($getComponent(node))?.children : undefined;

  return typeof children === "object" ? children : undefined;
}

// Content a component does not take moves out after it, and so on up to a place for it.
function $fitContent(node: ComponentBlockNode): void {
  const allowed = $structuredChildren(node);

  if (!allowed) {
    if (node.isEmpty()) node.append($createParagraphNode());

    return;
  }

  for (const child of node.getChildren().toReversed()) {
    if ($isRawNode(child)) continue;

    if ($isComponentNode(child)) {
      const { name } = $getComponent(child);

      if (name !== null && Object.hasOwn(allowed, name)) continue;
    }

    if ($isParagraphNode(child) && child.isEmpty()) child.remove();
    else node.insertAfter(child);
  }
}

// For the stylesheet, where `:has()` would look through the page with every line.
function $contentKind(node: ComponentBlockNode): "" | "none" | "line" {
  const children = node.getChildren();
  const [first] = children;

  if (!first) return "none";

  return children.length === 1 && $isParagraphNode(first) && first.isEmpty() ? "line" : "";
}

// The header is React's, see ComponentHeaders, and the content next to it Lexical's.
function createHostDOM(tag: "div" | "span"): HTMLElement {
  const doc = $getDocument();
  const dom = doc.createElement(tag);
  const header = doc.createElement(tag);
  const content = doc.createElement(tag);

  dom.dataset.component = tag === "div" ? "block" : "inline";
  header.dataset.componentHeader = "";
  header.contentEditable = "false";
  setDOMUnmanaged(header);
  content.dataset.componentContent = "";
  dom.append(header, content);

  return dom;
}

const childOf = (dom: HTMLElement, index: 0 | 1): HTMLElement => {
  const child = dom.children[index];

  if (!isHTMLElement(child)) throw new Error("A component host has a header and content.");

  return child;
};

/** The element the React header of a component with content renders into. */
export const headerOf = (dom: HTMLElement): HTMLElement => childOf(dom, 0);

/** The element Lexical renders the children of a component into. */
export const contentOf = (dom: HTMLElement): HTMLElement => childOf(dom, 1);
