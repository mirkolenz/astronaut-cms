import {
  isCollection,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
  Scalar,
  Schema,
  stringify as stringifyYaml,
  visit,
  type Document,
  type Pair,
  type ToStringOptions,
} from "yaml";
import { parseExpressionAt, type Expression, type SpreadElement } from "acorn";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import {
  isDataFormat,
  type DataFormat,
  type EntryFormat,
  type FileEntryLayout,
} from "@/shared/types";
import { unreachable } from "@/shared/unreachable";
import {
  ContentValidationError,
  diagnostic,
  diagnosticPath,
  type Diagnostic,
} from "@/shared/diagnostics";
import { isRecord } from "@/shared/field-schema";
import { sameJson } from "@/shared/json";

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
        diagnostic("TOML cannot store this value.", diagnosticPath(issue.path)),
      ),
    );
  }

  return result.data;
}

// Astro reads YAML with these options, so a merge key (`<<`) reads the same.
const YAML_OPTIONS = { merge: true } as const;

// What astro reads as a date, since it parses YAML with the timestamp tag.
const TIMESTAMP = new Schema({ customTags: ["timestamp"] }).tags.find(
  (tag) => tag.tag === "tag:yaml.org,2002:timestamp",
)?.test;

const isTimestamp = (value: string): boolean => TIMESTAMP?.test(value) ?? false;

interface Frontmatter {
  format: "yaml" | "toml";
  /** The offsets of the text between the fences. */
  start: number;
  end: number;
}

const FENCES: ReadonlyMap<string, Frontmatter["format"]> = new Map([
  ["---", "yaml"],
  ["+++", "toml"],
]);

/** The lines of a text from an offset, each with its end and the start of the next. */
function* lines(
  text: string,
  from: number,
): Generator<{ start: number; end: number; next: number }> {
  for (let start = from; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const next = newline === -1 ? text.length : newline + 1;

    yield { start, end: newline === -1 ? text.length : newline, next };
    start = next;
  }
}

/**
 * The frontmatter a Markdown file opens with, as astro finds it: YAML in `---`
 * or TOML in `+++` fences, after blank lines, and the offset the body starts at,
 * the line after the closing fence. Only the lines up to that fence are read.
 */
function splitFrontmatter(raw: string): { frontmatter?: Frontmatter; bodyStart: number } {
  let open: (Frontmatter & { fence: string }) | undefined;

  for (const line of lines(raw, raw.startsWith("\uFEFF") ? 1 : 0)) {
    const text = raw.slice(line.start, line.end).trimEnd();

    if (open) {
      if (text !== open.fence) continue;

      const { format, start } = open;

      return { frontmatter: { format, start, end: line.start }, bodyStart: line.next };
    }

    if (text === "") continue;

    const format = FENCES.get(text);

    if (!format) break;

    open = { fence: text, format, start: line.next, end: line.next };
  }

  return { bodyStart: 0 };
}

/** The data a YAML, TOML or JSON file holds. */
function parseData(raw: string, format: DataFormat): unknown {
  switch (format) {
    case "yaml":
    case "yml":
      return (parseYaml(raw, YAML_OPTIONS) as unknown) ?? {};
    case "toml":
      return parseToml(raw);
    case "json":
      return JSON.parse(raw);
    default:
      return unreachable(format, "Unknown data format");
  }
}

/** A top-level `Map`, which an object layout keeps its order in, as the object it stands for. */
const plain = (value: unknown): unknown =>
  value instanceof Map ? Object.fromEntries(value) : value;

/** The entries of a record or a `Map`, or undefined for any other value. */
const entriesOf = (value: unknown): [string, unknown][] | undefined =>
  value instanceof Map ? [...value] : isRecord(value) ? Object.entries(value) : undefined;

/** A value without `undefined`, which a record leaves out and a list writes as null. */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item) ?? null);

  const entries = entriesOf(value)
    ?.filter(([, item]) => item !== undefined)
    .map(([key, item]): [string, unknown] => [key, stripUndefined(item)]);

  if (!entries) return value;

  return value instanceof Map ? new Map(entries) : Object.fromEntries(entries);
}

/**
 * `value` as a YAML, TOML or JSON file. Given the `source` it replaces, the
 * file is that source edited, so a save changes only what changed in value
 * and keeps the formatting, quoting and comments of everything else.
 */
function writeData(value: unknown, format: DataFormat, source?: string): string {
  const data = stripUndefined(value);
  const previous = source === undefined ? undefined : readSource(source, format);

  if (previous && sameJson(previous.value, plain(data))) return previous.text;

  switch (format) {
    case "yaml":
    case "yml":
      return writeYaml(data, previous?.text);
    case "toml":
      // smol-toml keeps no formatting, so an edit writes the file anew.
      return stringifyToml(serializableToml(plain(data)));
    case "json":
      return writeJson(data, previous);
    default:
      return unreachable(format, "Unknown data format");
  }
}

/** A file to edit, with the value it holds. */
interface Source {
  text: string;
  value: unknown;
}

/** The source parsed, or undefined for one too broken to edit, which a save then replaces. */
function readSource(text: string, format: DataFormat): Source | undefined {
  try {
    return { text, value: parseData(text, format) };
  } catch {
    return undefined;
  }
}

/** The text of the line `offset` is on, up to `offset`. */
const lineLead = (source: string, offset: number): string =>
  source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset);

/** `text` with the line endings of the `source` it replaces, which an edit would otherwise mix. */
function withLineEndings(text: string, source: string): string {
  const newline = source.indexOf("\n");
  const lf = text.replaceAll("\r\n", "\n");

  return newline > 0 && source[newline - 1] === "\r" ? lf.replaceAll("\n", "\r\n") : lf;
}

/** A body as its content and the whitespace around it: the blank lines before and all after it. */
function bodyParts(body: string): { lead: string; content: string; trail: string } {
  const text = body.trimEnd();
  const lineStart = text.lastIndexOf("\n", text.length - text.trimStart().length) + 1;

  return {
    lead: text.slice(0, lineStart),
    content: text.slice(lineStart),
    trail: body.slice(text.length),
  };
}

export function parseContent(
  rawContent: string,
  format: EntryFormat,
): { data: Record<string, unknown>; body: string } {
  if (isDataFormat(format)) {
    return { data: parseData(rawContent, format) as Record<string, unknown>, body: "" };
  }

  const { frontmatter, bodyStart } = splitFrontmatter(rawContent);
  const data = frontmatter
    ? parseData(rawContent.slice(frontmatter.start, frontmatter.end), frontmatter.format)
    : {};

  return { data: data as Record<string, unknown>, body: rawContent.slice(bodyStart) };
}

/**
 * An entry as a file, written over the `source` it replaces when there is one,
 * whose line endings it keeps.
 */
export function serializeContent(
  data: Record<string, unknown>,
  body: string,
  format: EntryFormat,
  source?: string,
): string {
  const text = isDataFormat(format)
    ? writeData(data, format, source)
    : writeDocument(data, body, source ?? "");

  return source === undefined ? text : withLineEndings(text, source);
}

/**
 * A Markdown document over its `source`, keeping the fences, language and blank lines there,
 * or a new one as `---\n{data}\n---\n\n{body}\n`, without frontmatter when it has no data.
 */
function writeDocument(data: Record<string, unknown>, body: string, source: string): string {
  const { frontmatter, bodyStart } = splitFrontmatter(source);
  const empty = Object.values(data).every((value) => value === undefined);
  let header = empty ? "" : `---\n${writeData(data, "yaml")}---\n`;

  if (frontmatter) {
    const { format, start, end } = frontmatter;
    const previous = source.slice(start, end);
    const written = writeData(data, format, previous);

    if (written === previous) header = source.slice(0, bodyStart);
    else if (!empty) header = source.slice(0, start) + written + source.slice(end, bodyStart);
  }

  const { content } = bodyParts(body);

  if (!content) return header;

  const previous = bodyParts(source.slice(bodyStart));
  const layout =
    previous.content && !!frontmatter === (header !== "")
      ? previous
      : { lead: header ? "\n" : "", trail: "\n" };

  return header + layout.lead + content + layout.trail;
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

/**
 * The entries of an array layout, and why an item is none: astro skips an item
 * without an id and keeps the last of a duplicate one, which a rewrite would drop.
 */
function arrayEntries(items: unknown[]): { entries: FileEntries; invalid: Diagnostic[] } {
  // A Map keeps the array's order even for integer-like ids, which an object
  // would move to the front.
  const entries: FileEntries = new Map();
  const invalid: Diagnostic[] = [];

  for (const [index, item] of items.entries()) {
    const id = entryId(item);
    const path = diagnosticPath([index]);

    if (!isRecord(item) || !id) {
      invalid.push(diagnostic("The item has no id or slug.", path));
    } else if (entries.has(id)) {
      invalid.push(diagnostic(`The id "${id}" is taken by an earlier item.`, path));
    } else {
      entries.set(id, item);
    }
  }

  return { entries, invalid };
}

/** A file collection's container, parsed. */
export interface MultiEntryFile {
  entries: FileEntries;
  layout: FileEntryLayout;
  /** The `$schema` key of an object layout, which astro skips and a rewrite keeps. */
  jsonSchema?: string;
  /** The file as read, which a rewrite edits. */
  source?: string;
  /** What the file holds that is no entry, which refuses a rewrite that would drop it. */
  invalid?: Diagnostic[];
}

/**
 * The keys of an object layout in file order. A JavaScript object moves
 * integer-like keys to the front, so a file with any reads them off its syntax tree.
 */
function keyOrder(raw: string, format: DataFormat, record: Record<string, unknown>): string[] {
  const keys = Object.keys(record);

  if (format === "toml" || !keys.some((key) => String(Number(key)) === key)) return keys;

  const written =
    format === "json"
      ? jsonProperties(parseExpressionAt(raw, 0, { ecmaVersion: "latest" })).keys()
      : yamlKeys(parseDocument(raw, YAML_OPTIONS).contents);

  // A merge key (`<<`) names no entry, and the keys it merges in follow.
  return [...new Set([...written].filter((key) => Object.hasOwn(record, key)).concat(keys))];
}

/** A YAML pair's key as an entry id, or undefined for one that is none. */
const pairKey = (pair: Pair): string | undefined =>
  isScalar(pair.key) ? idOf(pair.key.value) : undefined;

const yamlKeys = (node: unknown): string[] =>
  isMap(node) ? node.items.flatMap((pair) => pairKey(pair) ?? []) : [];

/**
 * Parses a file that contains multiple entries (used by file() loader collections).
 * Returns the entries keyed by ID in file order and the detected layout.
 */
export function parseMultiEntryFile(rawContent: string, format: DataFormat): MultiEntryFile {
  const parsed = parseData(rawContent, format);

  if (Array.isArray(parsed)) {
    const { entries, invalid } = arrayEntries(parsed);

    return {
      entries,
      layout: "array",
      source: rawContent,
      ...(invalid.length > 0 && { invalid }),
    };
  }

  const record = isRecord(parsed) ? parsed : {};
  // Only a string `$schema` is a schema reference; astro reads any other as an entry.
  const jsonSchema = typeof record.$schema === "string" ? record.$schema : undefined;
  const entries: FileEntries = new Map();
  const invalid: Diagnostic[] = [];

  for (const key of keyOrder(rawContent, format, record)) {
    const value = record[key];

    if (jsonSchema !== undefined && key === "$schema") continue;

    if (isRecord(value)) entries.set(key, value);
    else invalid.push(diagnostic("The entry is not an object.", diagnosticPath([key])));
  }

  return {
    entries,
    layout: "object",
    ...(jsonSchema !== undefined && { jsonSchema }),
    source: rawContent,
    ...(invalid.length > 0 && { invalid }),
  };
}

/**
 * Serializes multiple entries back into a single file string.
 * Preserves the original layout (array vs object).
 */
export function serializeMultiEntryFile(
  { entries, layout, jsonSchema, source, invalid }: MultiEntryFile,
  format: DataFormat,
): string {
  if (invalid) throw new ContentValidationError(invalid);

  // A Map, so an object layout keeps its order for integer-like ids too.
  const value =
    layout === "array"
      ? // A duplicate must update whichever field names the source,
        // or the next read would collapse it.
        // An unchanged numeric identifier keeps its type.
        [...entries].map(([id, data]) => {
          const key = idKey(data);
          const current = data[key];

          return { ...data, [key]: idOf(current) === id ? current : id };
        })
      : new Map<string, unknown>([
          ...(jsonSchema === undefined ? [] : [["$schema", jsonSchema] as const]),
          ...entries,
        ]);
  const text = writeData(value, format, source);

  return source === undefined ? text : withLineEndings(text, source);
}

/**
 * For each item of `next`, the item of `previous` it continues, each one at most
 * once: the one with its id, or for an item without one, the one at its
 * position unless an id claimed it. Any other item is new.
 */
function counterparts<T>(
  previous: readonly T[],
  previousId: (item: T) => string | undefined,
  next: readonly unknown[],
): (T | undefined)[] {
  const unclaimed = new Map(previous.entries());
  const byId = new Map<string, number>();

  for (const [index, item] of previous.entries()) {
    const id = previousId(item);

    if (id !== undefined && !byId.has(id)) byId.set(id, index);
  }

  const claim = (index: number | undefined): T | undefined => {
    if (index === undefined || !unclaimed.has(index)) return undefined;

    const item = unclaimed.get(index);

    unclaimed.delete(index);

    return item;
  };
  const ids = next.map(entryId);
  // Ids first, so a position an id claims is not handed to an item without one.
  const matches = ids.map((id) => (id === undefined ? undefined : claim(byId.get(id))));

  return matches.map((match, index) => (ids[index] === undefined ? claim(index) : match));
}

/** A value as YAML nodes take it, with a string astro would read as a date quoted. */
function yamlValue(value: unknown): unknown {
  if (typeof value === "string" && isTimestamp(value)) {
    const scalar = new Scalar(value);

    scalar.type = Scalar.QUOTE_DOUBLE;

    return scalar;
  }

  if (Array.isArray(value)) return value.map(yamlValue);

  const entries = entriesOf(value)?.map(([key, item]): [string, unknown] => [key, yamlValue(item)]);

  if (!entries) return value;

  return value instanceof Map ? new Map(entries) : Object.fromEntries(entries);
}

/**
 * `value` written over `node`, reusing every part of the old tree that still
 * holds the same value, so what a save leaves alone keeps its comments and
 * blank lines. Maps are matched by key and sequence items by `id`, falling back
 * to their position. A changed scalar keeps its quoting, and a replaced node
 * inherits the comments around the old one.
 */
function mergeYaml(doc: Document, node: unknown, value: unknown): unknown {
  if (isNode(node) && sameJson(node.toJSON(), plain(value))) return node;

  const entries = entriesOf(value);

  if (isMap(node) && entries) {
    const pairs = new Map(node.items.map((pair) => [pairKey(pair), pair]));

    node.items = entries.map(([key, item]) => {
      const pair = pairs.get(key);

      if (!pair) return doc.createPair(key, yamlValue(item));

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

  // A date keeps the text of a scalar that holds the same one.
  if (
    isScalar(node) &&
    value instanceof Date &&
    Date.parse(String(node.value)) === value.getTime()
  ) {
    return node;
  }

  if (isScalar(node) && typeof node.value === typeof value && typeof value !== "object") {
    // A plain date stays one, and a string that would turn into one is quoted.
    if (
      typeof value === "string" &&
      node.type === Scalar.PLAIN &&
      isTimestamp(value) &&
      !isTimestamp(String(node.value))
    ) {
      node.type = Scalar.QUOTE_DOUBLE;
    }

    node.value = value;

    return node;
  }

  const next = doc.createNode(yamlValue(value));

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
  if (source === undefined) return stringifyYaml(yamlValue(value), { lineWidth: 0 });

  const doc: Document = parseDocument(source, YAML_OPTIONS);
  const style = yamlStyle(doc, source);
  const merged = mergeYaml(doc, doc.contents, value);

  doc.contents = isNode(merged) ? merged : doc.createNode(merged);

  return doc.toString(style);
}

type JsonNode = Expression | SpreadElement;

/** The values of an object expression by key, in source order. */
const jsonProperties = (node: JsonNode | undefined): Map<string, Expression> =>
  new Map(
    node?.type === "ObjectExpression"
      ? node.properties.flatMap((prop) =>
          prop.type === "Property" && prop.key.type === "Literal"
            ? [[String(prop.key.value), prop.value] as const]
            : [],
        )
      : [],
  );

/**
 * `value` written over the JSON `source`. A part that still holds the same
 * value keeps its text, and a changed one is printed with the source's indent.
 */
function writeJson(value: unknown, source: Source | undefined): string {
  const text = source?.text ?? "";
  const root = source && parseExpressionAt(text, 0, { ecmaVersion: "latest" });
  const first =
    root?.type === "ObjectExpression"
      ? root.properties[0]
      : root?.type === "ArrayExpression"
        ? root.elements[0]
        : undefined;
  const lead = first ? lineLead(text, first.start) : "";
  const indent = lead !== "" && lead.trim() === "" ? lead : "  ";

  // `old` is the value `node` spells, parsed once with the whole source.
  const print = (
    value: unknown,
    node: JsonNode | undefined,
    old: unknown,
    depth: number,
  ): string => {
    if (node && sameJson(old, plain(value))) return text.slice(node.start, node.end);

    const outer = indent.repeat(depth);
    const inner = outer + indent;

    if (Array.isArray(value) && value.length > 0) {
      const olds: unknown[] = Array.isArray(old) ? old : [];
      const nodes = node?.type === "ArrayExpression" ? node.elements : [];
      const matches = counterparts([...olds.keys()], (index) => entryId(olds[index]), value);
      const lines = value.map((item, index) => {
        const match = matches[index];

        return match === undefined
          ? inner + print(item, undefined, undefined, depth + 1)
          : inner + print(item, nodes[match] ?? undefined, olds[match], depth + 1);
      });

      return `[\n${lines.join(",\n")}\n${outer}]`;
    }

    const pairs = entriesOf(value) ?? [];

    if (pairs.length > 0) {
      const olds = isRecord(old) ? old : {};
      const props = jsonProperties(node);
      const lines = pairs.map(
        ([key, item]) =>
          `${inner}${JSON.stringify(key)}: ${print(item, props.get(key), olds[key], depth + 1)}`,
      );

      return `{\n${lines.join(",\n")}\n${outer}}`;
    }

    return JSON.stringify(plain(value), null, indent).replaceAll("\n", `\n${outer}`);
  };

  if (!root) return `${print(value, undefined, undefined, 0)}\n`;

  return text.slice(0, root.start) + print(value, root, source?.value, 0) + text.slice(root.end);
}
