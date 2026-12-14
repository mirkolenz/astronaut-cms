/**
 * Lowers a live Zod v4 schema into a serializable {@link FieldSchema}. Runs in
 * Node (content collections) and in the browser (CMS component props); the
 * resulting plain object is what crosses the boundary, so no Zod instance ever
 * does.
 *
 * Introspection goes through Zod's public surface: `instanceof` against the
 * exported schema classes, their public accessors (`.unwrap()`, `.options`,
 * `.element`, `.shape`, `.valueType`, `.meta()`), the public typed `.def`,
 * `z.toJSONSchema()` for declarative constraints (min/max, multipleOf, ...),
 * and the typed `_zod.def` of a string's checks for its patterns, flags included.
 */
import { z } from "astro/zod";
import type { ContentI18n } from "@/shared/i18n";
import {
  CMS_IMAGE,
  CMS_FILE,
  CMS_REFERENCE,
  CMS_LINK,
  CMS_ANCHOR,
  CMS_LOCALIZED,
  CMS_RICH_TEXT,
  CMS_MARKERS,
  type FieldMeta,
  type FieldMods,
  type FieldSchema,
  isRecord,
} from "@/shared/field-schema";

// Bounds recursion through `z.lazy` and pathologically deep schemas: a
// self-referential schema would otherwise expand forever. Past this depth the
// field degrades to "unknown" (raw editor) rather than blowing the stack.
const MAX_DEPTH = 10;

/**
 * Lowers a (live) Zod v4 schema into a serializable {@link FieldSchema}. `i18n`
 * lays a `localized()` field out as one field per content language, the default
 * one required. Without content languages it stays a record.
 */
export function zodToFieldSchema(schema: unknown, i18n: ContentI18n | null = null): FieldSchema {
  return lower(schema, 0, i18n);
}

function lower(input: unknown, depth: number, i18n: ContentI18n | null): FieldSchema {
  if (depth > MAX_DEPTH) return { type: "unknown" };

  const mods: FieldMods = {};
  const meta: FieldMeta = {};
  let schema: unknown = input;

  // Peel wrappers via their public accessors, outermost first: every modifier
  // records itself only if it is not already set, so the outermost occurrence of
  // each is the one that wins. `.nonoptional()` is how a schema takes back an
  // `.optional()` further in, which is why it writes the same flag. Only
  // `readonly` is fully transparent. A pipe keeps its output side, unless that
  // is a bare transform, whose input is the field then.
  while (schema instanceof z.ZodType) {
    readMeta(schema, meta);

    if (schema instanceof z.ZodOptional) {
      if (!("optional" in mods)) mods.optional = true;
      schema = schema.unwrap();
    } else if (schema instanceof z.ZodNonOptional) {
      if (!("optional" in mods)) mods.optional = false;
      schema = schema.unwrap();
    } else if (schema instanceof z.ZodNullable) {
      mods.nullable = true;
      schema = schema.unwrap();
    } else if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) {
      if (!("default" in mods)) mods.default = schema.def.defaultValue;
      schema = schema.unwrap();
    } else if (schema instanceof z.ZodCatch) {
      mods.catch = true;
      schema = schema.unwrap();
    } else if (schema instanceof z.ZodPipe) {
      schema =
        schema.out instanceof z.ZodTransform && !isMarked(schema.out) ? schema.in : schema.out;
    } else if (schema instanceof z.ZodReadonly) {
      schema = schema.unwrap();
    } else {
      break;
    }
  }

  const base = convertBase(schema, depth, i18n);
  if (mods.optional) base.optional = true;
  if (mods.nullable) base.nullable = true;
  if ("default" in mods) base.default = mods.default;
  if (mods.catch) base.catch = true;

  return Object.assign(base, meta);
}

// The presentation keys of `.meta()`, outermost first like the modifiers, so
// `z.string().meta({ title }).optional()` and `z.string().optional().meta({ title })`
// read the same.
function readMeta(schema: z.ZodType, meta: FieldMeta): void {
  const data = schema.meta();

  if (typeof data?.title === "string") meta.label ??= data.title;
  if (typeof data?.description === "string") meta.description ??= data.description;
  if (typeof data?.group === "string") meta.group ??= data.group;
  if (data?.multiline === true) meta.multiline ??= true;
  if (isStringRecord(data?.labels)) meta.labels ??= data.labels;
}

const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((label) => typeof label === "string");

// A transform the CMS gave a meaning, such as resolving an `image()`.
const isMarked = (schema: z.ZodType): boolean => {
  const meta = schema.meta();

  return CMS_MARKERS.some((key) => meta?.[key] !== undefined);
};

// The literals `FieldSchema` can hold, which leaves out `undefined` and bigints.
const isFieldLiteral = (value: unknown): value is string | number | boolean | null =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

// Reads a schema's declarative constraints (min/max, regex, multipleOf, ...) via
// Zod's public `toJSONSchema` projection rather than its internal check list, so
// the lowering tracks the documented API. `unrepresentable: "any"` keeps an inner
// type Zod can't project (a Date, a transform) from throwing, and any other
// failure degrades to an empty schema, i.e. no constraints captured.
function constraintsOf(schema: z.ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any" });
  } catch {
    return {};
  }
}

// `z.int()` advertises the JS safe-integer range as its bounds; those sentinels
// are not real user constraints, so they are dropped.
function realBound(value: unknown, sentinel: number): number | undefined {
  return typeof value === "number" && value !== sentinel ? value : undefined;
}

function convertBase(schema: unknown, depth: number, i18n: ContentI18n | null): FieldSchema {
  if (!(schema instanceof z.ZodType)) return { type: "unknown" };

  const meta = schema.meta();
  if (meta?.[CMS_IMAGE] === "repo") return { type: "image", repoOnly: true };
  if (meta?.[CMS_IMAGE]) return { type: "image" };
  if (meta?.[CMS_FILE]) return { type: "file" };
  if (meta?.[CMS_LINK]) return { type: "string", format: "link" };

  const richText = meta?.[CMS_RICH_TEXT];
  if (richText === "block" || richText === "inline") return { type: "string", richText };

  const ref = meta?.[CMS_REFERENCE];
  if (typeof ref === "string") return { type: "reference", collection: ref };

  const next = depth + 1;

  // `z.email()` / `z.url()` are dedicated `ZodStringFormat` classes; plain strings
  // are `ZodString`. The JSON Schema projection surfaces length and the email/uri
  // format, and the checks every `.regex()` (or startsWith/endsWith) with its flags.
  if (schema instanceof z.ZodString || schema instanceof z.ZodStringFormat) {
    const js = constraintsOf(schema);
    const field: FieldSchema = { type: "string" };
    if (js.format === "email") field.format = "email";
    else if (js.format === "uri") field.format = "url";
    if (typeof js.minLength === "number") field.minLength = js.minLength;
    if (typeof js.maxLength === "number") field.maxLength = js.maxLength;
    // A formatted string implies its own pattern; only keep an explicit regex.
    const patterns = [schema.def, ...(schema.def.checks ?? []).map((check) => check._zod.def)]
      .flatMap((def) => ("pattern" in def && def.pattern instanceof RegExp ? [def.pattern] : []))
      .map(({ source, flags }) => ({ source, flags }));

    if (!field.format && patterns.length > 0) field.patterns = patterns;

    // An anchor is plain text the CMS also reads as the target of a link.
    if (meta?.[CMS_ANCHOR]) field.format = "anchor";
    return field;
  }

  // `ZodNumberFormat` (the integer variants z.int / int32 / int64 / safeint)
  // extends `ZodNumber`, so this catches both. Integers project to JSON Schema
  // `type: "integer"`; bounds and `multipleOf` project to the numeric keywords.
  if (schema instanceof z.ZodNumber) {
    const js = constraintsOf(schema);
    const field: FieldSchema = { type: "number" };
    if (js.type === "integer") field.integer = true;
    const min = realBound(js.minimum, Number.MIN_SAFE_INTEGER);
    const max = realBound(js.maximum, Number.MAX_SAFE_INTEGER);
    if (min !== undefined) field.min = min;
    if (max !== undefined) field.max = max;
    if (typeof js.exclusiveMinimum === "number") field.exclusiveMin = js.exclusiveMinimum;
    if (typeof js.exclusiveMaximum === "number") field.exclusiveMax = js.exclusiveMaximum;
    if (typeof js.multipleOf === "number") field.multipleOf = js.multipleOf;
    return field;
  }

  if (schema instanceof z.ZodBoolean) return { type: "boolean" };

  if (schema instanceof z.ZodDate) return { type: "date" };

  if (schema instanceof z.ZodEnum) return { type: "enum", options: schema.options };

  if (schema instanceof z.ZodNull) return { type: "literal", value: null };

  if (schema instanceof z.ZodLiteral) {
    // A multi-value literal is just a union of single literals; lower it that
    // way for a uniform shape.
    const values = schema.def.values;

    if (!values.every(isFieldLiteral)) return { type: "unknown" };

    if (values.length > 1) {
      return { type: "union", variants: values.map((value) => ({ type: "literal", value })) };
    }

    return { type: "literal", value: values[0] ?? null };
  }

  if (schema instanceof z.ZodArray) {
    const js = constraintsOf(schema);
    const field: FieldSchema = { type: "array", element: lower(schema.element, next, i18n) };
    if (typeof js.minItems === "number") field.minItems = js.minItems;
    if (typeof js.maxItems === "number") field.maxItems = js.maxItems;
    return field;
  }

  // The form edits a fixed number of items, so a rest has no faithful shape.
  if (schema instanceof z.ZodTuple) {
    return schema.def.rest
      ? { type: "unknown" }
      : { type: "tuple", items: schema.def.items.map((item) => lower(item, next, i18n)) };
  }

  if (schema instanceof z.ZodObject) {
    const shape: Record<string, FieldSchema> = {};
    for (const [key, value] of Object.entries(schema.shape)) shape[key] = lower(value, next, i18n);
    return schema.def.catchall instanceof z.ZodNever
      ? { type: "object", shape, strict: true }
      : { type: "object", shape };
  }

  if (schema instanceof z.ZodRecord) {
    const value = lower(schema.valueType, next, i18n);

    if (!meta?.[CMS_LOCALIZED] || !i18n) return { type: "record", value };

    const shape = Object.fromEntries(
      i18n.locales.map((locale) => [
        locale,
        locale === i18n.defaultLocale ? value : { ...value, optional: true },
      ]),
    );

    // A language the site does not have would never be shown.
    return { type: "object", shape, strict: true, localized: true };
  }

  if (schema instanceof z.ZodUnion) {
    // `ZodDiscriminatedUnion` extends `ZodUnion`; its discriminator drives the
    // dedicated variant editor. A plain union has none.
    const variants = schema.options.map((option) => lower(option, next, i18n));
    const discriminator =
      schema instanceof z.ZodDiscriminatedUnion ? schema.def.discriminator : undefined;
    return typeof discriminator === "string"
      ? { type: "union", discriminator, variants }
      : { type: "union", variants };
  }

  if (schema instanceof z.ZodIntersection) {
    // Flatten an intersection of two object schemas into one merged object so
    // both the form and the agent see a single field map. Non-object operands
    // have no faithful flat shape, so they degrade to "unknown". The merged
    // object refuses other keys only when both sides do.
    const left = lower(schema.def.left, next, i18n);
    const right = lower(schema.def.right, next, i18n);
    if (left.type === "object" && right.type === "object") {
      return {
        type: "object",
        shape: { ...left.shape, ...right.shape },
        ...(left.strict && right.strict && { strict: true }),
      };
    }
    return { type: "unknown" };
  }

  if (schema instanceof z.ZodLazy) return lower(schema.unwrap(), next, i18n);

  return { type: "unknown" };
}
