import { z } from "astro/zod";
import { contentDate } from "@/shared/validation";
import { isRecord, type FieldSchema } from "@/shared/field-schema";
import {
  allowedLinks,
  containsLink,
  isLinkLike,
  LINK_DESCRIPTION,
  PLAIN_TEXT_MESSAGE,
} from "@/shared/links";
import { ANCHOR_DESCRIPTION, anchorIds } from "@/shared/anchors";
import { weakMemo } from "@/shared/memo";
import { parseRichText } from "@/shared/rich-text";

// The name of a file or an entry, which an empty text never is.
const NAME = z.string().min(1, "Expected a value, not an empty text.");

const EMAIL = z.email();

// A value of no known shape can still hold text a component renders as a link.
const UNKNOWN = z.unknown().refine((value) => !containsLink(value), PLAIN_TEXT_MESSAGE);

// A pattern this runtime cannot compile, such as one with a newer flag, goes unchecked.
function regExp(source: string, flags: string): RegExp | undefined {
  try {
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}

/**
 * Rebuilds a live Zod validator from a serialized {@link FieldSchema}, the inverse
 * of `zodToFieldSchema`, so the browser can expose the content model to an agent
 * as JSON Schema and validate its writes. What the lowering could not capture
 * (refinements, transforms) collapses to the base type, so it is never stricter
 * than the original, except for the link policy of `links.ts`, a `localized()`
 * value taking no language the site lacks, and a file or reference that is empty.
 *
 * It keeps what it accepts as it came, since the tools write that output:
 * objects let unknown keys through and a `.catch()` keeps the input.
 */
function base(field: FieldSchema): z.ZodType {
  switch (field.type) {
    case "string": {
      let s = field.format === "url" ? z.url() : z.string();

      if (typeof field.minLength === "number") s = s.min(field.minLength);

      if (typeof field.maxLength === "number") s = s.max(field.maxLength);

      for (const { source, flags } of field.patterns ?? []) {
        const pattern = regExp(source, flags);

        if (pattern) s = s.regex(pattern);
      }

      // Zod's own email check, wrapped to stay a plain string, since its regex is too long for a model to read.
      if (field.format === "email") {
        return s
          .refine((value) => EMAIL.safeParse(value).success, "Expected an email address.")
          .describe("Email address.");
      }

      // A declared URL has to be one a visitor may follow, and only a declared one may be a URL at all.
      if (field.format === "url") return allowedLinks(s);

      if (field.format === "link") return allowedLinks(s).describe(LINK_DESCRIPTION);

      const { richText } = field;

      if (richText) {
        const description =
          richText === "inline"
            ? "One paragraph of inline Markdown."
            : "Markdown with paragraphs, headings, lists and blockquotes.";

        return s
          .check((ctx) => {
            parseRichText(ctx.value, richText, ctx);
          })
          .describe(`${description} Bold, italic, code and safe links. No images or HTML.`);
      }

      const text = s.refine((value) => !isLinkLike(value), PLAIN_TEXT_MESSAGE);

      return field.format === "anchor" ? anchorIds(text).describe(ANCHOR_DESCRIPTION) : text;
    }

    case "number": {
      let n = field.integer ? z.int() : z.number();

      if (typeof field.min === "number") n = n.min(field.min);

      if (typeof field.max === "number") n = n.max(field.max);

      if (typeof field.exclusiveMin === "number") n = n.gt(field.exclusiveMin);

      if (typeof field.exclusiveMax === "number") n = n.lt(field.exclusiveMax);

      if (typeof field.multipleOf === "number") n = n.multipleOf(field.multipleOf);

      return n;
    }

    case "boolean":
      return z.boolean();

    // A refinement keeps Zod's ISO regex out of the tools' JSON schemas.
    case "date":
      return z
        .string()
        .refine((value) => !!contentDate(value), "Expected a date.")
        .describe('ISO date, e.g. "2026-01-31".');

    case "enum": {
      if (field.options.length === 0) return z.never();

      if (field.options.every((option): option is string => typeof option === "string")) {
        return z.enum(field.options as [string, ...string[]]);
      }

      return z.literal(field.options);
    }

    case "literal":
      return z.literal(field.value);

    // A stored path or id says nothing about what makes one valid, so a short note saves a rejected write.
    case "image":
    case "file":
      return NAME.describe(
        field.type === "image" && field.repoOnly
          ? "The `ref` of a repository media file, as listMedia reports it."
          : "The `ref` of a media file, as listMedia reports it.",
      );

    case "reference":
      return NAME.describe(`Id of an entry in the "${field.collection}" collection.`);

    case "array": {
      let a = z.array(fieldSchemaToZod(field.element));

      if (typeof field.minItems === "number") a = a.min(field.minItems);

      if (typeof field.maxItems === "number") a = a.max(field.maxItems);

      return a;
    }

    case "tuple":
      return field.items.length
        ? z.tuple(field.items.map(fieldSchemaToZod) as [z.ZodType, ...z.ZodType[]])
        : z.array(UNKNOWN);

    case "object": {
      const shape: Record<string, z.ZodType> = {};

      for (const [key, value] of Object.entries(field.shape)) shape[key] = fieldSchemaToZod(value);
      return field.strict ? z.strictObject(shape) : z.object(shape);
    }

    case "record":
      return z.record(z.string(), fieldSchemaToZod(field.value));

    case "union": {
      const variants = field.variants.map(fieldSchemaToZod);

      if (variants.length < 2) return variants[0] ?? z.unknown();

      // The discriminator is only set for unions whose variants are all objects, so the cast is sound.
      if (field.discriminator !== undefined) {
        return z.discriminatedUnion(
          field.discriminator,
          variants as [z.ZodObject, z.ZodObject, ...z.ZodObject[]],
        );
      }

      return z.union(variants as [z.ZodType, z.ZodType, ...z.ZodType[]]);
    }

    case "unknown":
      return UNKNOWN;
  }
}

// The field's `.meta()` title and description, so an agent reading the JSON Schema sees what the form shows.
// A hint the base type carries follows the author's description rather than giving way to it.
function withMeta(schema: z.ZodType, { label, description }: FieldSchema): z.ZodType {
  const meta: { title?: string; description?: string } = {};

  if (label !== undefined) meta.title = label;
  if (description !== undefined)
    meta.description = [description, schema.description].filter(Boolean).join("\n");

  return Object.keys(meta).length ? schema.meta(meta) : schema;
}

/**
 * Reconstructs a Zod schema for a single field, applying its modifier flags.
 * Memoized, since reconstruction costs far more than the parse it enables.
 */
export const fieldSchemaToZod = weakMemo((field: FieldSchema): z.ZodType => {
  let schema = withMeta(base(field), field);

  if (field.nullable) schema = schema.nullable();

  if (field.optional) schema = schema.optional();

  if (field.default !== undefined) schema = schema.default(field.default);
  // Outermost, so it covers every other modifier: a caught field never fails,
  // which is the whole point of representing `.catch()` rather than peeling it.
  // The fallback is immaterial,
  // since every caller reads the issues, not the output.
  if (field.catch) schema = schema.catch(undefined as never);

  return schema;
});

type UnionField = Extract<FieldSchema, { type: "union" }>;

// The variants of a discriminated union by the literal values of their tag.
const variantIndex = weakMemo(({ discriminator, variants }: UnionField) => {
  const index = new Map<unknown, FieldSchema>();

  for (const variant of variants) {
    const tag =
      discriminator && variant.type === "object" ? variant.shape[discriminator] : undefined;
    const values = tag?.type === "literal" ? [tag.value] : tag?.type === "enum" ? tag.options : [];

    for (const value of values) if (!index.has(value)) index.set(value, variant);
  }

  return index;
});

/**
 * The variant of `schema` that `value` belongs to.
 * A discriminated union is resolved by its tag alone, looked up by its value,
 * a plain union by the first variant that validates.
 */
export function activeVariant(schema: UnionField, value: unknown): FieldSchema | undefined {
  const { discriminator, variants } = schema;

  if (discriminator) {
    if (!isRecord(value)) return undefined;

    const tag = value[discriminator];

    return (
      variantIndex(schema).get(tag) ??
      variants.find((variant) => {
        const field = variant.type === "object" ? variant.shape[discriminator] : undefined;

        return field !== undefined && fieldSchemaToZod(field).safeParse(tag).success;
      })
    );
  }

  return variants.find((variant) => fieldSchemaToZod(variant).safeParse(value).success);
}
