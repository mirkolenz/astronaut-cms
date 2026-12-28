import {
  CST,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
  Scalar,
  Schema,
  visit,
  type Document,
  type Node,
  type Pair,
  type ScalarTag,
  type Tags,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { extractFrontmatter } from "astro/markdown";
import { z } from "astro/zod";
import { contentDate } from "@/shared/validation";
import { PRINT_WIDTH, chomp, isBlank, toLf, trimBody } from "@/shared/text-edits";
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
import { errorMessage } from "@/shared/errors";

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

// What astro reads as a date, since it parses YAML with the timestamp tag.
const TIMESTAMP = new Schema({ customTags: ["timestamp"] }).tags.find(
  (tag) => tag.tag === "tag:yaml.org,2002:timestamp",
)?.test;

const isTimestamp = (value: unknown): boolean => TIMESTAMP?.test(String(value)) ?? false;

/** Dates are written as such and read as strings, which keep what was written. */
const DATE_TAG: ScalarTag = {
  tag: "tag:yaml.org,2002:timestamp",
  default: true,
  identify: (value) => value instanceof Date,
  resolve: (text) => text,
  stringify: ({ value }) => (value instanceof Date ? value.toISOString() : String(value)),
};

/** Reuses a parsed number token and gives a new negative zero its sign. */
const numberSpelling = ({ value, source }: Scalar): string | undefined =>
  source ?? (Object.is(value, -0) ? "-0" : undefined);

type StringifyContext = Parameters<NonNullable<ScalarTag["stringify"]>>[1];

/** The parsed text of a string folded over several lines, while it fits where it is written. */
function stringSpelling(
  { srcToken, type, comment }: Scalar,
  { indent, indentStep, inFlow, implicitKey }: StringifyContext,
): string | undefined {
  if (inFlow || implicitKey || !srcToken || !CST.isScalar(srcToken)) return undefined;

  const [, ...rest] = srcToken.source.split("\n");

  if (rest.length === 0 || rest.some((line) => !isBlank(line) && !line.startsWith(indent)))
    return undefined;

  if (srcToken.type !== "block-scalar") return srcToken.source;

  // The indentation of a block is that of the collection around it.
  if (srcToken.indent + indentStep.length !== indent.length) return undefined;

  const keepsEnd = srcToken.props.some(
    (prop) => prop.type === "block-scalar-header" && prop.source.includes("+"),
  );

  // The serializer keeps literal lines, and places comments and blank lines at the end itself.
  if (type !== Scalar.BLOCK_FOLDED || comment || keepsEnd) return undefined;

  // It writes the last line break too, which the end of a file may lack.
  return chomp(CST.stringify(srcToken));
}

const SPELLED_TAGS: ReadonlySet<string> = new Set([
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:str",
]);

const isSpelledTag = (tag: Tags[number]): tag is ScalarTag =>
  typeof tag === "object" && SPELLED_TAGS.has(tag.tag);

/** Writes a scalar nobody touched as the source has it. */
const keepSpelling = (tag: ScalarTag): ScalarTag => ({
  ...tag,
  stringify: (item, ctx, ...args) =>
    (typeof item.value === "string" ? stringSpelling(item, ctx) : numberSpelling(item)) ??
    tag.stringify?.(item, ctx, ...args) ??
    String(item.value),
});

// Astro merges keys (`<<`) as well.
const YAML_OPTIONS = {
  merge: true,
  customTags: (tags: Tags): Tags => [
    DATE_TAG,
    ...tags.map<Tags[number]>((tag) => (isSpelledTag(tag) ? keepSpelling(tag) : tag)),
  ],
};

interface Frontmatter {
  format: "yaml" | "toml";
  /** The text between the fences. */
  text: string;
}

/** Astro owns the boundaries. The CMS needs the original tokens to edit the data. */
function splitFrontmatter(raw: string): { frontmatter?: Frontmatter; body: string } {
  const header = extractFrontmatter(raw);

  if (header === undefined) return { body: trimBody(raw) };

  const document = raw.trimStart();
  const format = document.startsWith("+++") ? "toml" : "yaml";
  const text = header.replace(/^[ \t]*\r?\n/, "");

  return {
    frontmatter: { format, text },
    body: trimBody(document.slice(3 + header.length + 3)),
  };
}

/** The data a YAML, TOML or JSON file holds, a malformed one being a validation error. */
function parseData(raw: string, format: DataFormat): unknown {
  try {
    switch (format) {
      case "yaml":
      case "yml":
        return stripUndefined(parseYaml(raw, YAML_OPTIONS)) ?? {};
      case "toml":
        return parseToml(raw);
      case "json":
        return JSON.parse(raw);
      default:
        return unreachable(format, "Unknown data format");
    }
  } catch (error) {
    throw new ContentValidationError([
      diagnostic(`Cannot parse this ${format.toUpperCase()} file. ${errorMessage(error)}`),
    ]);
  }
}

/** The entries of a record or a `Map`, or undefined for any other value. */
const entriesOf = (value: unknown): [string, unknown][] | undefined =>
  value instanceof Map ? [...value] : isRecord(value) ? Object.entries(value) : undefined;

/** Compares stored values without losing distinctions that JSON.stringify erases. */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;

  if (a instanceof Date) {
    const iso = a.toISOString();

    if (b instanceof Date) return iso === b.toISOString();

    if (typeof b !== "string") return false;

    return iso === b || (isTimestamp(b) && iso === contentDate(b)?.toISOString());
  }

  if (b instanceof Date) return sameData(b, a);

  if (Array.isArray(a))
    return (
      Array.isArray(b) && a.length === b.length && a.every((value, i) => sameData(value, b[i]))
    );

  if (!isRecord(a) || !isRecord(b)) return false;

  const keys = Object.keys(a);

  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]))
  );
}

/** A value without `undefined`, which a record leaves out and a list writes as null. */
function stripUndefined(value: unknown, parents = new Set<unknown>()): unknown {
  const entries = entriesOf(value);

  if (!entries && !Array.isArray(value)) return value;

  if (parents.has(value))
    throw new ContentValidationError([diagnostic("The data contains a circular alias.")]);

  parents.add(value);
  const clean = (item: unknown) => stripUndefined(item, parents);
  const cleaned = entries?.flatMap(([key, item]): [string, unknown][] =>
    item === undefined ? [] : [[key, clean(item)]],
  );
  const result = Array.isArray(value)
    ? Array.from(value, (item) => clean(item) ?? null)
    : value instanceof Map
      ? new Map(cleaned)
      : Object.fromEntries(cleaned ?? []);
  parents.delete(value);

  return result;
}

function storedAs(data: unknown, parsed: unknown, text: string, format: DataFormat): boolean {
  if (!(data instanceof Map)) return sameData(data, parsed);

  if (!isRecord(parsed) || !sameData(Object.fromEntries(data), parsed)) return false;

  const entryKeys = (keys: Iterable<string>) =>
    [...keys].filter((key) => key !== "$schema" || typeof parsed[key] !== "string");

  return sameData(entryKeys(data.keys()), entryKeys(keyOrder(text, format, parsed)));
}

/** Reuses unchanged source and verifies edits against the values and order to store. */
function writeData(
  value: unknown,
  format: DataFormat,
  source?: string,
  origin?: EntryOrigin,
): string {
  const clean = stripUndefined(value);
  // A TOML table reads back as an object, which lists integer-like keys first.
  const data =
    format === "toml" && clean instanceof Map
      ? new Map(Object.entries(Object.fromEntries(clean)))
      : clean;

  try {
    const previous = source === undefined ? undefined : readSource(source, format);

    if (source !== undefined && storedAs(data, previous, source, format)) return source;

    const text = source === undefined || previous === undefined ? "" : toLf(source);
    const print = (keepsStrings: boolean): string =>
      format === "toml"
        ? stringifyToml(serializableToml(data instanceof Map ? Object.fromEntries(data) : data))
        : writeTree(data, text, format, keepsStrings, origin);
    const isStored = (written: string): boolean => {
      try {
        return storedAs(data, parseData(written, format), written, format);
      } catch {
        return false;
      }
    };
    // Strings as the source has them, or else as the serializer writes them.
    const written = [true, false].values().map(print).find(isStored);

    if (written !== undefined) return written;

    throw new ContentValidationError([
      diagnostic(`The edited ${format.toUpperCase()} would change its values or entry order.`),
    ]);
  } catch (error) {
    if (error instanceof ContentValidationError) throw error;

    throw new ContentValidationError([
      diagnostic(`Cannot safely rewrite this ${format.toUpperCase()} file. ${errorMessage(error)}`),
    ]);
  }
}

/** Writes JSON or YAML using the original syntax tree to preserve numbers and key order. */
function writeTree(
  data: unknown,
  source: string,
  format: DataFormat,
  keepsStrings: boolean,
  origin?: EntryOrigin,
): string {
  const json = format === "json";
  const doc: Document = parseDocument(source, {
    ...YAML_OPTIONS,
    merge: !json,
    uniqueKeys: !json,
    keepSourceTokens: keepsStrings,
  });

  if (doc.errors[0]) throw doc.errors[0];

  if (!json) {
    expandAliases(doc);
    visit(doc, {
      Map(_, map) {
        map.items = expandedPairs(map);
      },
    });
  }

  if (origin) nameEntry(doc, origin);

  doc.contents = mergeYaml(doc, doc.contents, data);

  return json ? `${printJson(doc.contents)}\n` : printYaml(doc, keepsStrings);
}

/** Resolves aliases before any edit can change the preceding anchor they refer to. */
function expandAliases(doc: Document): void {
  const anchors = new Map<string, Node>();

  visit(doc, {
    Value(_, node) {
      if (node.anchor) anchors.set(node.anchor, node);
    },
    Alias(_, node, path) {
      const target = anchors.get(node.source);

      if (!target || path.includes(target))
        throw new ContentValidationError([
          diagnostic(`Cannot expand YAML alias "*${node.source}".`),
        ]);

      const copy = target.clone();

      if (!isNode(copy)) throw new Error("Cannot clone YAML node.");

      removeAnchors(copy);
      copy.commentBefore = node.commentBefore;
      copy.comment = [node.comment, copy.comment].filter(Boolean).join("\n") || undefined;
      copy.spaceBefore = node.spaceBefore;

      return copy;
    },
  });
}

function removeAnchors(node: Node): void {
  visit(node, {
    Value(_, value) {
      delete value.anchor;
    },
  });
}

/** Whether a collection is on one line in its source, or a new list that needs no more. */
function isOneLine({ srcToken, items }: YAMLMap | YAMLSeq): boolean {
  if (srcToken?.type !== "flow-collection" || srcToken.items.length === 0)
    return items.every(isScalar);

  // What follows the bracket belongs to the token too.
  const [bracket] = srcToken.end;

  return !CST.stringify({ ...srcToken, end: bracket ? [bracket] : [] }).includes("\n");
}

/**
 * Native JSON quoting and standard indentation, with keys and numbers from the syntax tree.
 * What fits on one line, after `lead` characters, stays there.
 */
function printJson(node: unknown, indent = "", lead = 0): string {
  if (isScalar(node)) {
    const spelling = typeof node.value === "number" ? numberSpelling(node) : undefined;

    return spelling ?? JSON.stringify(node.value);
  }

  if (!isMap(node) && !isSeq(node)) return "{}";

  const [open, space, close] = isMap(node) ? ["{", " ", "}"] : ["[", "", "]"];

  if (node.items.length === 0) return open + close;

  const inner = `${indent}  `;
  const items = node.items.map((item) => {
    const key = isPair(item) ? `${JSON.stringify(pairKey(item))}: ` : "";

    return key + printJson(isPair(item) ? item.value : item, inner, key.length);
  });
  const line = `${open}${space}${items.join(", ")}${space}${close}`;

  // A comma may follow.
  const fits = !line.includes("\n") && indent.length + lead + line.length < PRINT_WIDTH;

  return fits && isOneLine(node)
    ? line
    : `${open}\n${inner}${items.join(`,\n${inner}`)}\n${indent}${close}`;
}

/** Gives the entry `from` the new id, or a copy of it, which names no anchors. */
function nameEntry(doc: Document, { from, id, isCopy }: EntryOrigin): void {
  const items: unknown[] = isMap(doc.contents) || isSeq(doc.contents) ? doc.contents.items : [];
  const source = items.find(
    (item) => (isPair(item) ? pairKey(item) : isNode(item) && entryId(item.toJS(doc))) === from,
  );

  if (!isPair(source) && !isMap(source)) return;

  const entry = isCopy ? source.clone() : source;
  const value = isPair(entry) ? entry.value : entry;

  if (isCopy) {
    const last = leadOf(items.at(-1));
    const lead = leadOf(entry);

    items.push(entry);

    if (lead) {
      lead.commentBefore = undefined;
      lead.spaceBefore = last?.spaceBefore;
    }

    if (isNode(value)) removeAnchors(value);
  }

  if (isPair(entry)) entry.key = mergeYaml(doc, entry.key, id);

  if (isMap(entry)) {
    const key = idKey(entry.toJS(doc));

    entry.set(key, mergeYaml(doc, entry.get(key, true), id));
  }
}

/** Quote new strings that Astro would otherwise load as dates, and pad `{ a: 1 }` but not `[a]`. */
function printYaml(doc: Document, keepsStrings: boolean): string {
  visit(doc, {
    Collection(_, node) {
      const print = node.toString.bind(node);
      const flowCollectionPadding = isMap(node) ? " " : "";

      node.toString = (ctx, ...args) => print(ctx && { ...ctx, flowCollectionPadding }, ...args);
    },
    Scalar(_, node) {
      if (typeof node.value !== "string") return;

      // The serializer writes the comment of a blank block as its text.
      const isLost = !keepsStrings && node.value.trim() === "";

      if (isLost || (!node.type && isTimestamp(node.value))) node.type = Scalar.QUOTE_DOUBLE;
    },
  });

  return doc.toString({ lineWidth: 0 });
}

/** The data of a source. An explicit JSON replacement can repair invalid JSON. */
function readSource(text: string, format: DataFormat): unknown {
  try {
    return parseData(text, format);
  } catch (error) {
    if (format !== "json") throw error;

    return undefined;
  }
}

/** The data of an entry, which has to be a mapping. */
function parseRecord(raw: string, format: DataFormat): Record<string, unknown> {
  const data = parseData(raw, format);

  if (!isRecord(data)) {
    throw new ContentValidationError([diagnostic("The data has to be a mapping of fields.")]);
  }

  return data;
}

export function parseContent(
  rawContent: string,
  format: EntryFormat,
): { data: Record<string, unknown>; body: string } {
  if (isDataFormat(format)) return { data: parseRecord(rawContent, format), body: "" };

  const { frontmatter, body } = splitFrontmatter(rawContent);

  return { data: frontmatter ? parseRecord(frontmatter.text, frontmatter.format) : {}, body };
}

/** An entry as a file, written over the `source` it replaces when there is one. */
export function serializeContent(
  data: Record<string, unknown>,
  body: string,
  format: EntryFormat,
  source?: string,
): string {
  return isDataFormat(format)
    ? writeData(data, format, source)
    : writeDocument(data, trimBody(body), source);
}

/**
 * A Markdown document as `---\n{data}\n---\n\n{body}\n`, without frontmatter when it
 * has no data, and in the frontmatter language of its `source`.
 */
function writeDocument(data: Record<string, unknown>, body: string, source = ""): string {
  const previous = splitFrontmatter(source);
  const { format, text } = previous.frontmatter ?? { format: "yaml", text: "" };
  const written = writeData(data, format, text);

  if (written === text && body === previous.body) return source;

  const empty = Object.values(data).every((value) => value === undefined);
  const fence = format === "toml" ? "+++" : "---";
  const header = empty && written !== text ? "" : toLf(written);
  // A body that starts with a fence needs an empty frontmatter to not be read as one.
  const isFenced = header !== "" || extractFrontmatter(body) !== undefined;

  return [isFenced && `${fence}\n${header}${fence}\n`, body && `${body}\n`]
    .filter(Boolean)
    .join("\n");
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
export function arrayEntries(items: unknown[]): { entries: FileEntries; invalid: Diagnostic[] } {
  // A Map keeps the array's order even for integer-like ids, which an object
  // would move to the front.
  const entries: FileEntries = new Map();
  const invalid: Diagnostic[] = [];

  for (const [index, item] of items.entries()) {
    const id = entryId(item);
    const path = [index];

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

/** The entry `from` that is renamed to `id`, or copied. */
export interface EntryOrigin {
  from: string;
  id: string;
  isCopy: boolean;
}

/** A file collection's container, parsed. */
export interface MultiEntryFile {
  entries: FileEntries;
  layout: FileEntryLayout;
  /** The `$schema` key of an object layout, which astro skips and a rewrite keeps. */
  jsonSchema?: string;
  /** The file as read, which a rewrite edits. */
  source?: string;
  /** The entry whose text a renamed or copied one keeps. */
  origin?: EntryOrigin;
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

  const written = yamlKeys(parseDocument(raw, YAML_OPTIONS).contents);

  // A merge key (`<<`) names no entry, and the keys it merges in follow.
  return [...new Set(written.filter((key) => Object.hasOwn(record, key)).concat(keys))];
}

/** A YAML pair's key as an entry id, or undefined for one that is none. */
const pairKey = (pair: Pair): string | undefined =>
  isScalar(pair.key) ? idOf(pair.key.value) : undefined;

/** Whether a YAML pair is a merge key (`<<`). */
const isMerge = ({ key }: Pair): boolean => isScalar(key) && typeof key.value === "symbol";

/** Expands merge keys in source order. Explicit keys and earlier merge sources take priority. */
function expandedPairs(map: YAMLMap): Pair[] {
  if (!map.items.some(isMerge)) return map.items;

  const seen = new Set(map.items.filter((pair) => !isMerge(pair)).map(pairKey));

  return map.items.flatMap((pair) => {
    if (!isMerge(pair)) return [pair];

    const sources = isSeq(pair.value) ? pair.value.items : [pair.value];
    const expanded = sources
      .filter(isMap)
      .flatMap(expandedPairs)
      .filter((entry) => {
        const key = pairKey(entry);

        if (seen.has(key)) return false;

        seen.add(key);

        return true;
      });
    const comments = [pair.key, pair.value].flatMap((node) =>
      isNode(node) ? [node.commentBefore, node.comment] : [],
    );
    const target = leadOf(expanded[0]) ?? map;

    target.commentBefore =
      [...comments, target.commentBefore].filter(Boolean).join("\n") || undefined;

    return expanded;
  });
}

const yamlKeys = (node: unknown): string[] =>
  isMap(node) ? node.items.flatMap((pair) => pairKey(pair) ?? []) : [];

/** Whether a YAML file spells its root as `null`, which holds no entries, unlike a file without content. */
function isNullRoot(raw: string, format: DataFormat): boolean {
  const root =
    format === "yaml" || format === "yml" ? parseDocument(raw, YAML_OPTIONS).contents : null;

  return isScalar(root) && root.value === null;
}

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

  if (!isRecord(parsed) || isNullRoot(rawContent, format)) {
    throw new ContentValidationError([
      diagnostic("The file has to hold a list or a mapping of entries."),
    ]);
  }

  const record = parsed;
  // Only a string `$schema` is a schema reference; astro reads any other as an entry.
  const jsonSchema = typeof record.$schema === "string" ? record.$schema : undefined;
  const entries: FileEntries = new Map();
  const invalid: Diagnostic[] = [];

  for (const key of keyOrder(rawContent, format, record)) {
    const value = record[key];

    if (jsonSchema !== undefined && key === "$schema") continue;

    if (isRecord(value)) entries.set(key, value);
    else invalid.push(diagnostic("The entry is not an object.", [key]));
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
  { entries, layout, jsonSchema, source, origin, invalid }: MultiEntryFile,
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

  return writeData(value, format, source, origin);
}

/** Anonymous list items have no stable id. Compare their contents independent of key order. */
function itemKey(value: unknown): string {
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);

  if (Array.isArray(value)) return `[${value.map(itemKey).join(",")}]`;

  if (!isRecord(value)) return JSON.stringify(value);

  const keys = Object.keys(value).sort();

  return `{${keys.map((key) => `${JSON.stringify(key)}:${itemKey(value[key])}`).join(",")}}`;
}

/**
 * For each item of `next`, the node of `previous` it continues, each one at most
 * once: the one with its id, or for an item without one, the one with the same
 * value or else the one at its position. Any other item is new.
 */
function counterparts(doc: Document, previous: unknown[], next: unknown[]): unknown[] {
  const keyOf = (item: unknown): string => {
    const id = entryId(item);

    return id === undefined ? itemKey(item) : `id:${id}`;
  };
  const places = Map.groupBy(previous.keys(), (index) => {
    const item = previous[index];

    return keyOf(isNode(item) ? item.toJS(doc) : item);
  });

  // Equal values keep their original spellings in source order, even after rounding.
  for (const indices of places.values()) indices.reverse();

  const matches = next.map((item) => places.get(keyOf(item))?.pop());
  const claimed = new Set(matches);

  return next.map((item, index) => {
    const match = matches[index];

    if (match !== undefined) return previous[match];

    return entryId(item) === undefined && !claimed.has(index) ? previous[index] : undefined;
  });
}

/** The node of an item that holds the blank line before it. */
function leadOf(item: unknown): Node | undefined {
  const lead = isPair(item) ? item.key : item;

  return isNode(lead) ? lead : undefined;
}

/** Replaces the items of a collection, with blank lines between them if all had one. */
function replaceItems<T>(node: { items: T[] }, next: T[]): void {
  const [first, ...rest] = node.items.map((item) => leadOf(item)?.spaceBefore);
  const isSpaced = rest.length > 0 && rest.every(Boolean);

  for (const [index, item] of next.entries()) {
    const lead = leadOf(item);

    if (lead && index === 0) lead.spaceBefore = first;
    else if (lead && isSpaced) lead.spaceBefore = true;
  }

  node.items = next;
}

/** An object used twice is written twice, as JSON has no alias. */
const NEW_NODE = { aliasDuplicateObjects: false };

/**
 * `value` written over `node`, reusing every part of the old tree that still
 * holds the same value, so what a save leaves alone keeps its comments and
 * blank lines. Maps are matched by key and sequence items by `id`, falling back
 * to their position. A replaced node hands on the comments around it.
 */
function mergeYaml(doc: Document, node: unknown, value: unknown): Node {
  if (isNode(node) && !(value instanceof Map) && sameData(node.toJS(doc), value)) return node;

  const entries = entriesOf(value);

  if (isMap(node) && entries) {
    const pairs = new Map(node.items.map((pair) => [pairKey(pair), pair]));

    const next = entries.map(([key, item]) => {
      const pair = pairs.get(key);

      if (!pair) return doc.createPair(key, item, NEW_NODE);

      pair.value = mergeYaml(doc, pair.value, item);

      return pair;
    });

    replaceItems(node, next);

    return node;
  }

  if (isSeq(node) && Array.isArray(value)) {
    const items = counterparts(doc, node.items, value);

    replaceItems(
      node,
      value.map((item, index) => mergeYaml(doc, items[index], item)),
    );

    return node;
  }

  const next = doc.createNode(value, NEW_NODE);

  // A plain date stays one, any other string is spelled anew.
  if (isScalar(node) && isScalar(next) && isTimestamp(node.value)) next.type = node.type;

  if (isNode(node)) {
    if (!isAlias(node) && !isAlias(next)) next.anchor = node.anchor;

    next.commentBefore = node.commentBefore;
    next.comment = node.comment;
    next.spaceBefore = node.spaceBefore;
  }

  return next;
}
