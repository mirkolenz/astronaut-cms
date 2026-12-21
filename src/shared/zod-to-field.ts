/** Lowers a live Zod v4 schema into a serializable {@link FieldSchema}, in Node and in the browser. */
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

// Past this depth a field degrades to "unknown", so a self-referential schema cannot expand forever.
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

  // Wrappers are peeled outermost first and each modifier keeps the first value it sees,
  // so `.nonoptional()` takes back an `.optional()` further in.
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
      // A file stores what a pipe takes in where it converts the type, else the output keeps its markers and checks.
      const { in: input, out } = schema;

      schema = isMarked(out) || !converts(input, out) ? out : input;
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

// Outermost first like the modifiers, so `.meta()` reads the same before and after `.optional()`.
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
const isMarked = (schema: unknown): boolean => {
  const meta = schema instanceof z.ZodType ? schema.meta() : undefined;

  return CMS_MARKERS.some((key) => meta?.[key] !== undefined);
};

// A transform the CMS gave no meaning, on its own or ending the input, converts what the file stores.
const converts = (input: unknown, out: unknown): boolean =>
  [out, input instanceof z.ZodPipe ? input.out : undefined].some(
    (step) => step instanceof z.ZodTransform && !isMarked(step),
  );

// The literals `FieldSchema` can hold, which leaves out `undefined` and bigints.
const isFieldLiteral = (value: unknown): value is string | number | boolean | null =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

// Declarative constraints come from the JSON Schema projection, and any type it cannot project yields none.
function constraintsOf(schema: z.ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { unrepresentable: "any" });
  } catch {
    return {};
  }
}

// `z.int()` advertises the safe-integer range as its bounds, which no user set.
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

  if (schema instanceof z.ZodString || schema instanceof z.ZodStringFormat) {
    const js = constraintsOf(schema);
    const field: FieldSchema = { type: "string" };

    if (js.format === "email") field.format = "email";
    else if (js.format === "uri") field.format = "url";

    if (typeof js.minLength === "number") field.minLength = js.minLength;

    if (typeof js.maxLength === "number") field.maxLength = js.maxLength;

    // A format implies its own pattern, kept unless the CMS names the format.
    const patterns = [schema.def, ...(schema.def.checks ?? []).map((check) => check._zod.def)]
      .flatMap((def) => ("pattern" in def && def.pattern instanceof RegExp ? [def.pattern] : []))
      .map(({ source, flags }) => ({ source, flags }));

    if (!field.format && patterns.length > 0) field.patterns = patterns;

    // An anchor is plain text the CMS also reads as the target of a link.
    if (meta?.[CMS_ANCHOR]) field.format = "anchor";

    return field;
  }

  // `z.int()` and its variants extend `ZodNumber`.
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
    const values = schema.def.values;

    if (!values.every(isFieldLiteral)) return { type: "unknown" };

    // A multi-value literal is a union of single literals.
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
    // A discriminated union extends `ZodUnion`, and its discriminator drives the variant editor.
    const variants = schema.options.map((option) => lower(option, next, i18n));
    const discriminator =
      schema instanceof z.ZodDiscriminatedUnion ? schema.def.discriminator : undefined;

    return typeof discriminator === "string"
      ? { type: "union", discriminator, variants }
      : { type: "union", variants };
  }

  if (schema instanceof z.ZodIntersection) {
    // Only two objects merge into one field map, any other operands have no flat shape.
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
