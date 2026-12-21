/**
 * What a component of an MDX body says by its name and attributes: its props as
 * values, the label and summary it goes by, and where it may go. Every change
 * returns a new component and rewrites only the attribute it sets, so those the
 * form cannot read keep their source text.
 */
import i18n from "i18next";
import type { Nodes, RootContent } from "mdast";
import type { Extension } from "mdast-util-from-markdown";
import type { MdxJsxFlowElement } from "mdast-util-mdx";
import type { ClientComponentDef, ComponentManifest } from "@/internal/user-config";
import { childComponents, componentLookup } from "@/shared/component-lookup";
import { objectShape } from "@/shared/field-schema";
import {
  attributeValue,
  isAttribute,
  isJsxElement,
  valueToAttribute,
  type JsxChild,
} from "@/shared/mdx-attributes";
import { weakMemo } from "@/shared/memo";
import {
  asRecord,
  getDefaultValue,
  imageValues,
  missingFields,
  textSummary,
} from "@/client/lib/field-values";

/** A component as it is written, apart from its children. A fragment has no name. */
export type Component = Pick<JsxChild, "name" | "attributes">;

declare module "mdast-util-mdx-jsx" {
  interface MdxJsxFlowElementData {
    /** Whether the tags are on the line of the text, which MDX then renders without a paragraph. */
    tight?: boolean;
  }
}

const isWhitespace = (node: Nodes) => node.type === "text" && !node.value.trim();

// ── Props ───────────────────────────────────────────────────────────

/**
 * The statically-known props of a component. An expression only a runtime can
 * produce is left out: the form cannot show it, and it survives untouched since
 * {@link withProp} rewrites nothing but the prop it sets. Read once per
 * component, which every change replaces, so the props are not to be changed.
 */
export const readProps = weakMemo((component: Component): Record<string, unknown> => {
  const props: Record<string, unknown> = {};

  for (const attr of component.attributes) {
    if (!isAttribute(attr)) continue;

    const value = attributeValue(attr);

    if (value.known) props[attr.name] = value.value;
  }

  return props;
});

/** The component with one prop set, or removed for `undefined`. */
export function withProp(component: Component, key: string, value: unknown): Component {
  if (value === undefined) {
    return {
      ...component,
      attributes: component.attributes.filter((attr) => !isAttribute(attr, key)),
    };
  }

  const attribute = valueToAttribute(key, value);

  return {
    ...component,
    attributes: component.attributes.some((attr) => isAttribute(attr, key))
      ? component.attributes.map((attr) => (isAttribute(attr, key) ? attribute : attr))
      : [...component.attributes, attribute],
  };
}

/** What an instance is called in the admin. */
export function labelOf(def: ClientComponentDef | undefined, component: Component): string {
  return def?.label ?? component.name ?? i18n.t(($) => $.editors.fragment);
}

/** The one-line name of an instance, such as its title. */
export function summaryOf(
  def: ClientComponentDef | undefined,
  component: Component,
): string | undefined {
  return textSummary(objectShape(def?.props) ?? {}, readProps(component), def?.summary);
}

/** The images an instance holds, such as those of a gallery. */
export const imagesOf = (def: ClientComponentDef | undefined, component: Component): string[] =>
  def?.props ? imageValues(def.props, readProps(component)) : [];

/** The labels of the required props an instance leaves out. */
export function missingProps(def: ClientComponentDef | undefined, component: Component): string[] {
  const shape = objectShape(def?.props);

  // A spread may supply any prop, so none can be said to be missing.
  if (!shape || component.attributes.some((attr) => !isAttribute(attr))) return [];

  const written = new Set(
    component.attributes.filter((attr) => isAttribute(attr)).map((attr) => attr.name),
  );

  return missingFields(shape, (key) => !written.has(key));
}

/** A new instance, without the props it still needs, which a save asks for. */
export const newComponent = (name: string, def: ClientComponentDef): Component => ({
  name,
  attributes: Object.entries(asRecord(getDefaultValue(def.props))).map(([key, value]) =>
    valueToAttribute(key, value),
  ),
});

// ── Structured children ─────────────────────────────────────────────

// MDX groups single-line tags in a paragraph. Only unwrap a paragraph made
// entirely of the block components this parent accepts, never mixed prose.
export function structuredBlocks<T extends RootContent>(
  nodes: T[],
  allowed: ComponentManifest,
): (T | MdxJsxFlowElement)[] {
  return nodes.flatMap<T | MdxJsxFlowElement>((node) => {
    if (node.type !== "paragraph") return [node];

    const blocks: MdxJsxFlowElement[] = [];

    for (const item of node.children) {
      if (isWhitespace(item)) continue;
      if (item.type !== "mdxJsxTextElement" || !item.name || allowed[item.name]?.kind !== "flow")
        return [node];

      blocks.push({
        ...item,
        type: "mdxJsxFlowElement",
        children: item.children.length ? [{ type: "paragraph", children: item.children }] : [],
        data: { tight: true },
      });
    }

    return blocks.length ? blocks : [node];
  });
}

export function structuredChildrenExtension(components: ComponentManifest): Extension {
  const defs = componentLookup(components);
  const visit = (node: Nodes): void => {
    if (!("children" in node)) return;

    if (node.type === "root" || node.type === "blockquote" || node.type === "listItem") {
      node.children = structuredBlocks(node.children, components);
    } else if (node.type === "mdxJsxFlowElement" && node.name) {
      const def = defs.get(node.name);

      if (def?.children)
        node.children = structuredBlocks(node.children, childComponents(def, components));
    }

    node.children.forEach(visit);
  };

  return { transforms: [visit] };
}

// ── Placement ───────────────────────────────────────────────────────

/**
 * The names of the components in `nodes` that do not belong there, where the
 * `allowed` ones go. A fragment passes its place on to its children.
 */
export function misplacedComponents(
  nodes: readonly RootContent[],
  allowed: Record<string, ClientComponentDef>,
  topLevel: Record<string, ClientComponentDef>,
): string[] {
  const check = (
    content: readonly RootContent[],
    defs: Record<string, ClientComponentDef>,
  ): string[] =>
    content.flatMap((node) => {
      if (!isJsxElement(node) || node.name === null)
        return "children" in node ? check(node.children, defs) : [];

      const def = Object.hasOwn(defs, node.name) ? defs[node.name] : undefined;

      return def ? check(node.children, childComponents(def, topLevel)) : [node.name];
    });

  return check(nodes, allowed);
}
