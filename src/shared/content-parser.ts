import {
  isCollection,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
  stringify as stringifyYaml,
  visit,
  type Document,
  type ToStringOptions,
} from "yaml";
import { parseExpressionAt, type Expression, type SpreadElement } from "acorn";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { frontmatter } from "micromark-extension-frontmatter";
import type { FileEntryLayout } from "@/shared/types";
import { ContentValidationError, diagnostic } from "@/shared/diagnostics";
import { isRecord } from "@/shared/field-schema";

interface TomlTable {
  [key: string]: TomlValue;
}

type TomlValue = string | number | bigint | boolean | Date | TomlValue[] | TomlTable;

const tomlValue: z.ZodType<TomlValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.custom<number>((value): value is number => typeof value === "number"),
    z.bigint(),
    z.boolean(),
    z.instanceof(Date),
    z.array(tomlValue),
    z.record(z.string(), tomlValue),
  ]),
);

const tomlTable = z.record(z.string(), tomlValue);

function serializableToml(data: unknown): Record<string, TomlValue> {
  const result = tomlTable.safeParse(data);

  if (!result.success) {
    throw new ContentValidationError(
      result.error.issues.map((issue) =>
        diagnostic("TOML cannot store this value.", issue.path.map(String).join(".")),
      ),
    );
  }

  return result.data;
}

/**
 * The YAML frontmatter a Markdown file opens with, the header holding it
 * up to the line after its closing fence, and the body after that.
 */
function splitFrontmatter(raw: string): { frontmatter?: string; header: string; body: string } {
  const [node] = fromMarkdown(raw, {
    extensions: [frontmatter()],
    mdastExtensions: [frontmatterFromMarkdown()],
  }).children;

  if (node?.type !== "yaml" || !node.position) return { header: "", body: raw };

  const newline = raw.indexOf("\n", node.position.end.offset);
  const end = newline === -1 ? raw.length : newline + 1;

  return { frontmatter: node.value, header: raw.slice(0, end), body: raw.slice(end) };
}

/** The data a YAML, TOML or JSON file holds. */
function parseData(raw: string, format: string): unknown {
  switch (format) {
    case "yaml":
    case "yml":
      return (parseYaml(raw) as unknown) ?? {};
    case "toml":
      return parseToml(raw);
    default:
      return JSON.parse(raw);
  }
}

/**
 * `value` as a YAML, TOML or JSON file. Given the `source` it replaces, the
 * file is that source edited, so a save changes only what changed in value
 * and keeps the formatting, quoting and comments of everything else.
 */
function writeData(value: unknown, format: string, source?: string): string {
  const previous = source === undefined ? undefined : readSource(source, format);

  if (previous && sameJson(previous.value, value)) return previous.text;

  switch (format) {
    case "yaml":
    case "yml":
      return writeYaml(value, previous?.text);
    case "toml":
      // smol-toml keeps no formatting, so an edit writes the file anew.
      return `${stringifyToml(serializableToml(value))}\n`;
    default:
      return writeJson(value, previous);
  }
}

/** A file to edit, with the value it holds. */
interface Source {
  text: string;
  value: unknown;
}

/** The source parsed, or undefined for one too broken to edit, which a save then replaces. */
function readSource(text: string, format: string): Source | undefined {
  try {
    return { text, value: parseData(text, format) };
  } catch {
    return undefined;
  }
}

/** The text of the line `offset` is on, up to `offset`. */
const lineLead = (source: string, offset: number): string =>
  source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset);

export function parseContent(
  rawContent: string,
  format: string,
): { data: Record<string, unknown>; body: string } {
  switch (format) {
    case "md":
    case "mdx":
    case "mdoc": {
      const { frontmatter, body } = splitFrontmatter(rawContent);
      const data = frontmatter === undefined ? {} : parseData(frontmatter, "yaml");

      return { data: data as Record<string, unknown>, body };
    }
    case "json":
    case "yaml":
    case "yml":
    case "toml":
      return { data: parseData(rawContent, format) as Record<string, unknown>, body: "" };
    default:
      return { data: {}, body: rawContent };
  }
}

/** An entry as a file, written over the `source` it replaces when there is one. */
export function serializeContent(
  data: Record<string, unknown>,
  body: string,
  format: string,
  source?: string,
): string {
  switch (format) {
    case "md":
    case "mdx":
    case "mdoc": {
      const { frontmatter, header } = source === undefined ? {} : splitFrontmatter(source);

      if (frontmatter === undefined && Object.keys(data).length === 0) return body;

      const yaml = writeData(data, "yaml", frontmatter);

      return yaml === frontmatter ? `${header}${body}` : `---\n${yaml.trimEnd()}\n---\n${body}`;
    }
    case "json":
    case "yaml":
    case "yml":
    case "toml":
      return writeData(data, format, source);
    default:
      return body;
  }
}

/** The entries of a file collection, keyed by id in the order the file holds them. */
export type FileEntries = Map<string, Record<string, unknown>>;

/** Astro names an array entry by `id` and falls back to `slug`. */
const idKey = (item: Record<string, unknown>): "id" | "slug" =>
  item.id == null && item.slug != null ? "slug" : "id";

/** An entry's id as the map keys it, or undefined for a value that is none. */
function idOf(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? `${value}`
    : undefined;
}

const entryId = (item: unknown): string | undefined =>
  isRecord(item) ? idOf(item[idKey(item)]) : undefined;

// A Map keeps the array's order even for integer-like ids, which an object
// would move to the front.
function arrayEntries(items: Record<string, unknown>[]): FileEntries {
  const entries: FileEntries = new Map();

  for (const item of items) {
    const id = entryId(item);

    if (id) entries.set(id, item);
  }

  return entries;
}

/** A file collection's container, parsed. */
export interface MultiEntryFile {
  entries: FileEntries;
  layout: FileEntryLayout;
  /** The `$schema` key of an object layout, which astro skips and a rewrite keeps. */
  jsonSchema?: string;
  /** The file as read, which a rewrite edits. */
  source?: string;
}

/**
 * Parses a file that contains multiple entries (used by file() loader collections).
 * Returns the entries keyed by ID in file order and the detected layout.
 */
export function parseMultiEntryFile(rawContent: string, format: string): MultiEntryFile {
  const parsed = parseData(rawContent, format);

  if (Array.isArray(parsed))
    return { entries: arrayEntries(parsed), layout: "array", source: rawContent };

  const record = (parsed ?? {}) as Record<string, unknown>;
  const { $schema, ...rest } = record;
  // Only a string `$schema` is a schema reference; astro reads any other as an entry.
  const isReference = typeof $schema === "string";
  const entries = Object.entries(isReference ? rest : record) as [
    string,
    Record<string, unknown>,
  ][];

  return {
    entries: new Map(entries),
    layout: "object",
    ...(isReference && { jsonSchema: $schema }),
    source: rawContent,
  };
}

/**
 * Serializes multiple entries back into a single file string.
 * Preserves the original layout (array vs object).
 */
export function serializeMultiEntryFile(
  { entries, layout, jsonSchema, source }: MultiEntryFile,
  format: string,
): string {
  if (layout === "array") {
    // A duplicate must update whichever field names the source,
    // or the next read would collapse it.
    // An unchanged numeric identifier keeps its type.
    const arr = [...entries].map(([id, data]) => {
      const key = idKey(data);
      const current = data[key];

      return { ...data, [key]: idOf(current) === id ? current : id };
    });

    return writeData(arr, format, source);
  }

  const record = {
    ...(jsonSchema !== undefined && { $schema: jsonSchema }),
    ...Object.fromEntries(entries),
  };

  return writeData(record, format, source);
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * For each item of `next`, the item of `previous` it continues:
 * the one with its id, or the one at its position when it has none.
 */
function counterparts<T>(
  previous: readonly T[],
  previousId: (item: T) => string | undefined,
  next: readonly unknown[],
): (T | undefined)[] {
  const byId = new Map(previous.map((item) => [previousId(item), item]));

  return next.map((item, index) => {
    const id = entryId(item);

    return id === undefined ? previous[index] : byId.get(id);
  });
}

/**
 * `value` written over `node`, reusing every part of the old tree that still
 * holds the same value, so what a save leaves alone keeps its comments and
 * blank lines. Maps are matched by key and sequence items by `id`, falling back
 * to their position. A changed scalar keeps its quoting, and a replaced node
 * inherits the comments around the old one.
 */
function mergeYaml(doc: Document, node: unknown, value: unknown): unknown {
  if (isNode(node) && sameJson(node.toJSON(), value)) return node;

  if (isMap(node) && isRecord(value)) {
    const pairs = new Map(
      node.items.map((pair) => [isScalar(pair.key) ? idOf(pair.key.value) : undefined, pair]),
    );

    node.items = Object.entries(value).map(([key, item]) => {
      const pair = pairs.get(key);

      if (!pair) return doc.createPair(key, item);

      pair.value = mergeYaml(doc, pair.value, item);

      return pair;
    });

    return node;
  }

  if (isSeq(node) && Array.isArray(value)) {
    const items = counterparts(
      node.items,
      (item) => (isMap(item) ? entryId({ id: item.get("id"), slug: item.get("slug") }) : undefined),
      value,
    );

    node.items = value.map((item, index) => mergeYaml(doc, items[index], item));

    return node;
  }

  if (isScalar(node) && typeof node.value === typeof value && typeof value !== "object") {
    node.value = value;

    return node;
  }

  const next = doc.createNode(value);

  if (isNode(node)) {
    next.commentBefore = node.commentBefore;
    next.comment = node.comment;
    next.spaceBefore = node.spaceBefore;
  }

  return next;
}

/**
 * The indentation of the source's block collections, which the YAML printer
 * otherwise sets to its own, read from the first nested map and sequence.
 */
function yamlStyle(doc: Document, source: string): ToStringOptions {
  const style: ToStringOptions = { lineWidth: 0 };
  const column = (offset: number): number => lineLead(source, offset).length;

  visit(doc, {
    Pair(_, { key, value }) {
      if (isNode(key) && isCollection(value) && !value.flow && key.range && value.range) {
        const offset = column(value.range[0]) - column(key.range[0]);

        if (isSeq(value)) style.indentSeq ??= offset > 0;
        else if (offset > 0) style.indent ??= offset;
      }

      return style.indentSeq !== undefined && style.indent !== undefined ? visit.BREAK : undefined;
    },
  });

  return style;
}

function writeYaml(value: unknown, source: string | undefined): string {
  if (source === undefined) return stringifyYaml(value, { lineWidth: 0 });

  const doc: Document = parseDocument(source);
  const style = yamlStyle(doc, source);
  const merged = mergeYaml(doc, doc.contents, value);

  doc.contents = isNode(merged) ? merged : doc.createNode(merged);

  return doc.toString(style);
}

type JsonNode = Expression | SpreadElement;

/**
 * `value` written over the JSON `source`. A part that still holds the same
 * value keeps its text, and a changed one is printed with the source's indent.
 */
function writeJson(value: unknown, source: Source | undefined): string {
  if (!source) return `${JSON.stringify(value, null, 2)}\n`;

  const { text, value: previous } = source;
  const root = parseExpressionAt(text, 0, { ecmaVersion: "latest" });
  const first =
    root.type === "ObjectExpression"
      ? root.properties[0]
      : root.type === "ArrayExpression"
        ? root.elements[0]
        : undefined;
  const lead = first ? lineLead(text, first.start) : "";
  const indent = lead !== "" && lead.trim() === "" ? lead : "  ";

  // `old` is the value `node` spells, parsed once with the whole source.
  const print = (value: unknown, node: JsonNode | undefined, old: unknown, depth: number): string => {
    if (node && sameJson(old, value)) return text.slice(node.start, node.end);

    const outer = indent.repeat(depth);
    const inner = outer + indent;

    if (Array.isArray(value) && value.length > 0) {
      const olds: unknown[] = Array.isArray(old) ? old : [];
      const nodes = node?.type === "ArrayExpression" ? node.elements : [];
      const matches = counterparts([...olds.keys()], (index) => entryId(olds[index]), value);
      const lines = value.map((item, index) => {
        const match = matches[index];

        return match === undefined
          ? inner + print(item ?? null, undefined, undefined, depth + 1)
          : inner + print(item ?? null, nodes[match] ?? undefined, olds[match], depth + 1);
      });

      return `[\n${lines.join(",\n")}\n${outer}]`;
    }

    const pairs = isRecord(value) ? Object.entries(value).filter(([, item]) => item !== undefined) : [];

    if (pairs.length > 0) {
      const olds = isRecord(old) ? old : {};
      const props = new Map(
        node?.type === "ObjectExpression"
          ? node.properties.flatMap((prop) =>
              prop.type === "Property" && prop.key.type === "Literal"
                ? [[String(prop.key.value), prop.value] as const]
                : [],
            )
          : [],
      );
      const lines = pairs.map(
        ([key, item]) =>
          `${inner}${JSON.stringify(key)}: ${print(item, props.get(key), olds[key], depth + 1)}`,
      );

      return `{\n${lines.join(",\n")}\n${outer}}`;
    }

    return JSON.stringify(value, null, indent).replaceAll("\n", `\n${outer}`);
  };

  return text.slice(0, root.start) + print(value, root, previous, 0) + text.slice(root.end);
}
