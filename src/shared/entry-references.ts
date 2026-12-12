/**
 * The entries an entry references, read off its loaded data along the part of
 * its collection schema that leads to a reference. The integration prunes the
 * schemas at build time, so the site walks only the fields that can hold one.
 * It mirrors `collectResolvableLeaves`, which walks raw data along the full
 * schema and picks a union's variant with zod, neither of which a site has.
 */
import { type FieldSchema, isRecord } from "@/shared/field-schema";

/** The part of a field schema that leads to a reference, see {@link referenceSchema}. */
export type ReferenceSchema =
  | { type: "reference"; collection: string }
  /** An object or a tuple, by the keys or positions holding a reference. */
  | { type: "fields"; fields: Record<string, ReferenceSchema> }
  /** An array or a record, every item alike. */
  | { type: "each"; item: ReferenceSchema }
  | { type: "union"; variants: ReferenceSchema[] };

/** An entry as a reference names it. */
export interface EntryReference {
  collection: string;
  id: string;
}

/**
 * The part of `field` that leads to a reference, null when it holds none.
 *
 * @example
 * referenceSchema({ type: "array", element: { type: "reference", collection: "team" } });
 * // { type: "each", item: { type: "reference", collection: "team" } }
 */
export function referenceSchema(field: FieldSchema): ReferenceSchema | null {
  switch (field.type) {
    case "reference":
      return { type: "reference", collection: field.collection };

    case "object":
      return fieldsSchema(Object.entries(field.shape));

    case "tuple":
      return fieldsSchema(Object.entries(field.items));

    case "array":
      return eachSchema(field.element);

    case "record":
      return eachSchema(field.value);

    case "union": {
      const variants = field.variants.flatMap((variant) => referenceSchema(variant) ?? []);

      return variants.length > 0 ? { type: "union", variants } : null;
    }

    default:
      return null;
  }
}

/** The collections a reference schema can name. */
export function referencedCollections(schema: ReferenceSchema): string[] {
  switch (schema.type) {
    case "reference":
      return [schema.collection];

    case "fields":
      return Object.values(schema.fields).flatMap(referencedCollections);

    case "each":
      return referencedCollections(schema.item);

    case "union":
      return schema.variants.flatMap(referencedCollections);
  }
}

function fieldsSchema(fields: [string, FieldSchema][]): ReferenceSchema | null {
  const pruned = Object.fromEntries(
    fields.flatMap(([key, field]) => {
      const schema = referenceSchema(field);

      return schema ? [[key, schema]] : [];
    }),
  );

  return Object.keys(pruned).length > 0 ? { type: "fields", fields: pruned } : null;
}

function eachSchema(item: FieldSchema): ReferenceSchema | null {
  const schema = referenceSchema(item);

  return schema && { type: "each", item: schema };
}

// The child of an object by key, or of a tuple by position.
function child(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value[Number(key)];

  return isRecord(value) ? value[key] : undefined;
}

// The items of an array or a record.
function items(value: unknown): unknown[] {
  return isRecord(value) || Array.isArray(value) ? Object.values(value) : [];
}

/**
 * The entries `value` references. Astro loads a `reference()` as an object
 * naming the entry, a CMS `reference` marker as a plain id. Every variant of a
 * union is walked, since loaded data no longer tells which one it parsed as.
 */
export function entryReferences(schema: ReferenceSchema, value: unknown): EntryReference[] {
  switch (schema.type) {
    case "reference": {
      const id = isRecord(value) ? value.id : value;

      return typeof id === "string" && id !== "" ? [{ collection: schema.collection, id }] : [];
    }

    case "fields":
      return Object.entries(schema.fields).flatMap(([key, field]) =>
        entryReferences(field, child(value, key)),
      );

    case "each":
      return items(value).flatMap((item) => entryReferences(schema.item, item));

    case "union":
      return schema.variants.flatMap((variant) => entryReferences(variant, value));
  }
}
