import { assert, describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { mdxFromMarkdown, type MdxJsxFlowElement } from "mdast-util-mdx";
import { mdxjs } from "micromark-extension-mdxjs";
import { objectShape, type FieldSchema } from "@/shared/field-schema";
import { attributeValue } from "@/shared/mdx-attributes";
import type { ClientComponentDef } from "@/internal/user-config";
import {
  misplacedComponents,
  missingProps,
  newComponent,
  readProps,
  structuredChildrenExtension,
  withProp,
  type Component,
} from "@/client/lib/component-tree";

const feature: ClientComponentDef = {
  props: {
    type: "object",
    shape: { title: { type: "string" }, icon: { type: "enum", options: ["a", "b"], default: "a" } },
  },
  kind: "flow",
  label: "Feature",
  description: null,
  summary: null,
  icon: null,
  collections: [],
};

const component = (name: string, children: MdxJsxFlowElement[] = []): MdxJsxFlowElement => ({
  type: "mdxJsxFlowElement",
  name,
  attributes: [],
  children,
});

it("reads single-line children as blocks, and keeps tags within prose", () => {
  const tile = { ...feature, children: "markdown" } as const;
  const components = { Grid: { ...feature, children: { Tile: tile } } };
  const { children } = fromMarkdown(
    "<Grid>\n  <Tile>**a**</Tile>\n  <Tile>b</Tile>\n\n  See <Tile>c</Tile>.\n</Grid>",
    {
      extensions: [mdxjs()],
      mdastExtensions: [...mdxFromMarkdown(), structuredChildrenExtension(components)],
    },
  );
  const [grid] = children;

  assert(grid?.type === "mdxJsxFlowElement");
  expect(grid.children.map(({ type }) => type)).toEqual([
    "mdxJsxFlowElement",
    "mdxJsxFlowElement",
    "paragraph",
  ]);
});

describe("props", () => {
  it("rewrites only the prop it sets", () => {
    const element: Component = {
      name: "Feature",
      attributes: [
        { type: "mdxJsxAttribute", name: "title", value: "A" },
        {
          type: "mdxJsxAttribute",
          name: "items",
          value: { type: "mdxJsxAttributeValueExpression", value: "list" },
        },
        { type: "mdxJsxExpressionAttribute", value: "...rest" },
      ],
    };
    const edited = withProp(element, "title", "B");

    expect(readProps(edited)).toEqual({ title: "B" });
    expect(edited.attributes[1]).toBe(element.attributes[1]);
    expect(edited.attributes[2]).toBe(element.attributes[2]);
    expect(readProps(withProp(edited, "title", undefined))).toEqual({});
  });

  it("starts a new component without what it still needs", () => {
    const props: FieldSchema = {
      type: "object",
      shape: {
        ...objectShape(feature.props),
        image: { type: "image" },
        isWide: { type: "boolean" },
        tags: { type: "array", element: { type: "string" } },
      },
    };

    expect(readProps(newComponent("Feature", { ...feature, props }))).toEqual({
      icon: "a",
      isWide: false,
      tags: [],
    });
  });

  it("reads literal values, leaving what needs a runtime unknown", () => {
    const expression = (value: string) =>
      attributeValue({
        type: "mdxJsxAttribute",
        name: "x",
        value: { type: "mdxJsxAttributeValueExpression", value },
      });
    const own = expression('{ "__proto__": 1 }');

    expect(expression("-3")).toEqual({ known: true, value: -3 });
    expect(expression('-"3"')).toEqual({ known: false });
    expect(own.known && Object.keys(own.value as object)).toEqual(["__proto__"]);
  });

  it("reports required props without a value, unless a spread may supply them", () => {
    const empty: Component = {
      name: "Feature",
      attributes: [],
    };

    expect(missingProps(feature, empty)).toEqual(["Title"]);
    expect(missingProps(feature, withProp(empty, "title", "A"))).toEqual([]);
    expect(
      missingProps(feature, {
        ...empty,
        attributes: [{ type: "mdxJsxExpressionAttribute", value: "...rest" }],
      }),
    ).toEqual([]);
  });
});

describe("placement", () => {
  it("reports components written where their definition does not allow them", () => {
    const top = { Grid: { ...feature, label: "Grid", children: { Feature: feature } } };

    expect(misplacedComponents([component("Grid", [component("Feature")])], top, top)).toEqual([]);
    expect(misplacedComponents([component("Feature")], top, top)).toEqual(["Feature"]);
  });
});
