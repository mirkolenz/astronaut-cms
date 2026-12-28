/**
 * Reading and writing the value of an MDX component prop, shared by the body walk and the admin's prop editor.
 * An attribute is a string literal (`title="x"`) or a braced JavaScript expression (`items={['a']}`), which is
 * ordinary JS and not JSON. Only literal data is evaluated, anything needing a runtime is reported as unknown.
 */
import {
  parseExpressionAt,
  type Expression as AcornExpression,
  type Property as AcornProperty,
} from "acorn";
import type { Expression, Property, Pattern } from "estree";
import { name as isIdentifierName } from "estree-util-is-identifier-name";
import type { Nodes } from "mdast";
import type {
  MdxJsxAttribute,
  MdxJsxExpressionAttribute,
  MdxJsxFlowElement,
  MdxJsxTextElement,
} from "mdast-util-mdx";
import { isRecord } from "@/shared/field-schema";
import type { TextEdit } from "@/shared/text-edits";

/** A component element, written as a block or within a line. */
export type JsxChild = MdxJsxFlowElement | MdxJsxTextElement;

export const isJsxElement = (node: Nodes): node is JsxChild =>
  node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";

/** A literal attribute rather than a spread expression, named `key` where one is given. */
export const isAttribute = (
  attr: MdxJsxAttribute | MdxJsxExpressionAttribute,
  key?: string,
): attr is MdxJsxAttribute =>
  attr.type === "mdxJsxAttribute" && (key === undefined || attr.name === key);

/** A statically-known attribute value, or `unknown` for one only a runtime has. */
export type StaticValue = { known: true; value: unknown } | { known: false };

const UNKNOWN: StaticValue = { known: false };

/** What an attribute is worth, with a bare `<C flag />` reading as `true`. */
export function attributeValue(attr: MdxJsxAttribute): StaticValue {
  const value = attr.value;

  if (value === null || value === undefined) return { known: true, value: true };

  if (typeof value === "string") return { known: true, value };

  try {
    return evaluate(parseExpressionAt(value.value, 0, { ecmaVersion: "latest" }));
  } catch {
    return UNKNOWN;
  }
}

/** Whether a list holds several lists, or several objects, of more than one item each. */
const isTable = (value: object): boolean =>
  Array.isArray(value) &&
  value.length > 1 &&
  [Array.isArray, isRecord].some((is) =>
    value.every((item) => is(item) && Object.keys(item).length > 1),
  );

/**
 * A value as JavaScript source, on one line where that, `indent` and `lead` more characters
 * fit within `width`, else with one item per line, the further ones starting with `indent`.
 * With a width, a table has one row per line.
 */
export function printExpression(value: unknown, width = Infinity, lead = 0, indent = ""): string {
  if (typeof value !== "object" || value === null || "toJSON" in value) {
    return JSON.stringify(value) ?? "null";
  }

  const array = Array.isArray(value);
  const entries: [string, unknown][] = array
    ? value.map((item) => ["", item])
    : Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [`${isIdentifierName(key) ? key : JSON.stringify(key)}: `, item]);
  const [open, close] = array ? ["[", "]"] : ["{", "}"];

  if (entries.length === 0) return open + close;

  const deeper = `${indent}  `;
  const items = entries.map(
    ([key, item]) => key + printExpression(item, width, key.length + 1, deeper),
  );
  const space = array ? "" : " ";
  const line = `${open}${space}${items.join(", ")}${space}${close}`;
  const fits = !line.includes("\n") && indent.length + lead + line.length <= width;

  if (fits && (width === Infinity || !isTable(value))) return line;

  return [open, ...items.map((item) => `${deeper}${item},`), indent + close].join("\n");
}

/** The edits that respell the literals of `node` which differ in `next`, a value of the same shape. */
export function literalEdits(node: Expression | Pattern, next: unknown): TextEdit[] {
  if (node.type === "ArrayExpression" && Array.isArray(next)) {
    return node.elements.flatMap((element, i) =>
      element && element.type !== "SpreadElement" ? literalEdits(element, next[i]) : [],
    );
  }

  if (node.type === "ObjectExpression" && isRecord(next)) {
    return node.properties.flatMap((property) => {
      if (property.type !== "Property") return [];

      const key = propertyKey(property);

      return key === null ? [] : literalEdits(property.value, next[key]);
    });
  }

  const current = evaluate(node);
  const [start, end] = node.range ?? [];

  if (!current.known || current.value === next || start === undefined || end === undefined) {
    return [];
  }

  return [{ start, end, text: JSON.stringify(next) }];
}

/** The attribute spelling a value, the inverse of {@link attributeValue}. */
export function valueToAttribute(name: string, value: unknown): MdxJsxAttribute {
  if (value === true) return { type: "mdxJsxAttribute", name, value: null };

  // A quoted string would lose the indentation of its lines, and what a table cell reads otherwise.
  if (typeof value === "string" && !/[\r\n|]/u.test(value))
    return { type: "mdxJsxAttribute", name, value };

  return {
    type: "mdxJsxAttribute",
    name,
    value: { type: "mdxJsxAttributeValueExpression", value: printExpression(value) },
  };
}

/** {@link valueToAttribute} as source text, a string in quotes where it needs no escaping. */
export function attributeSource(name: string, value: unknown): string {
  const { value: spelled } = valueToAttribute(name, value);

  if (spelled === null || spelled === undefined) return name;

  if (typeof spelled !== "string") return `${name}={${spelled.value}}`;

  return /["&]/u.test(spelled) ? `${name}={${JSON.stringify(spelled)}}` : `${name}="${spelled}"`;
}

function evaluate(node: Expression | Pattern | AcornExpression): StaticValue {
  switch (node.type) {
    case "Literal":
      // What JSON cannot spell is left to the runtime.
      return node.value instanceof RegExp ||
        typeof node.value === "bigint" ||
        node.value === Infinity
        ? UNKNOWN
        : { known: true, value: node.value };

    // A negative number is a unary minus over a literal, not a literal.
    case "UnaryExpression": {
      const argument = evaluate(node.argument);

      if (!argument.known) return UNKNOWN;

      if (node.operator === "-") {
        return typeof argument.value === "number"
          ? { known: true, value: -argument.value }
          : UNKNOWN;
      }

      if (node.operator === "!") return { known: true, value: !argument.value };

      return UNKNOWN;
    }

    case "TemplateLiteral":
      return node.expressions.length === 0
        ? { known: true, value: node.quasis[0]?.value.cooked }
        : UNKNOWN;

    case "ArrayExpression": {
      const items: unknown[] = [];

      for (const element of node.elements) {
        if (!element || element.type === "SpreadElement") return UNKNOWN;

        const item = evaluate(element);

        if (!item.known) return UNKNOWN;

        items.push(item.value);
      }

      return { known: true, value: items };
    }

    case "ObjectExpression": {
      const entries: [string, unknown][] = [];

      for (const property of node.properties) {
        if (property.type !== "Property" || property.computed) return UNKNOWN;

        const key = propertyKey(property);
        const item = evaluate(property.value);

        // A `__proto__` key sets the prototype at runtime, which no plain value stands for.
        if (key === null || key === "__proto__" || !item.known) return UNKNOWN;

        entries.push([key, item.value]);
      }

      return { known: true, value: Object.fromEntries(entries) };
    }

    default:
      return UNKNOWN;
  }
}

function propertyKey(property: Property | AcornProperty): string | null {
  if (property.key.type === "Identifier") return property.key.name;

  if (property.key.type === "Literal") return String(property.key.value);

  return null;
}
