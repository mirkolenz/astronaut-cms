import { isRecord, type FieldSchema } from "@/shared/field-schema";
import { activeVariant } from "@/shared/field-to-zod";
import type { DiagnosticPath } from "@/shared/diagnostics";

// Walks a (FieldSchema, value) pair in tandem and collects every leaf that holds
// a path to another resource, a cross-collection `reference`, an `image`/`file`
// asset or a `link`, and every `anchor` a link may target. These are the fields
// the lowered schema can only type as `string`, so their targets need a separate
// existence check.

export interface ResolvableLeaf {
  kind: "reference" | "image" | "file" | "link" | "anchor";
  /** Target collection, present only for references. */
  collection?: string;
  /** The image field accepts only repository files. */
  repoOnly?: true;
  value: string;
  path: DiagnosticPath;
  body?: true;
  /** Found in a value that no variant of its union accepts, so it is reported but never rewritten. */
  guess?: true;
}

/** Whether a leaf names a file of a media library. */
export const isAsset = (leaf: ResolvableLeaf): boolean =>
  leaf.kind === "image" || leaf.kind === "file";

/** Replaces a leaf with the string returned, keeps it with nothing returned. */
export type LeafVisitor = (leaf: ResolvableLeaf) => string | undefined;

export function collectResolvableLeaves(
  schema: FieldSchema,
  value: unknown,
  path: DiagnosticPath = [],
): ResolvableLeaf[] {
  const leaves: ResolvableLeaf[] = [];

  mapResolvableLeaves(
    schema,
    value,
    (leaf) => {
      leaves.push(leaf);

      return undefined;
    },
    path,
  );

  return leaves;
}

/**
 * `value` with every leaf `visit` returns a string for replaced by it. What
 * nothing replaces inside is returned as it is, so a walk that only reads copies nothing.
 */
export function mapResolvableLeaves(
  schema: FieldSchema,
  value: unknown,
  visit: LeafVisitor,
  path: DiagnosticPath = [],
): unknown {
  if (value === null || value === undefined) return value;

  const leaf = (kind: ResolvableLeaf["kind"], extra?: Partial<ResolvableLeaf>): unknown =>
    typeof value === "string" && value !== ""
      ? (visit({ kind, value, path, ...extra }) ?? value)
      : value;
  const map = (field: FieldSchema | undefined, item: unknown, key: string | number): unknown =>
    field ? mapResolvableLeaves(field, item, visit, [...path, key]) : item;

  switch (schema.type) {
    case "reference":
      return leaf("reference", { collection: schema.collection });

    case "image":
      return leaf("image", schema.repoOnly ? { repoOnly: true } : undefined);

    case "file":
      return leaf("file");

    case "string":
      return schema.format === "link" || schema.format === "anchor" ? leaf(schema.format) : value;

    case "object":
      return isRecord(value)
        ? mapRecord(
            value,
            Object.keys(schema.shape).filter((key) => Object.hasOwn(value, key)),
            (item, key) => map(schema.shape[key], item, key),
          )
        : value;

    case "record":
      return isRecord(value)
        ? mapRecord(value, Object.keys(value), (item, key) => map(schema.value, item, key))
        : value;

    case "array":
      return Array.isArray(value)
        ? mapArray(value, (item, i) => map(schema.element, item, i))
        : value;

    case "tuple":
      return Array.isArray(value)
        ? mapArray(value, (item, i) => map(schema.items[i], item, i))
        : value;

    case "union": {
      const variant = activeVariant(schema, value);

      if (variant) return mapResolvableLeaves(variant, value, visit, path);

      // An invalid value may still reference what a variant finds in it.
      const guess = schema.variants.find(
        (option) => collectResolvableLeaves(option, value).length > 0,
      );

      return guess
        ? mapResolvableLeaves(guess, value, (leaf) => visit({ ...leaf, guess: true }), path)
        : value;
    }

    default:
      return value;
  }
}

// The keys of a record mapped in order, the record itself where no item changed.
function mapRecord(
  value: Record<string, unknown>,
  keys: string[],
  map: (item: unknown, key: string) => unknown,
): Record<string, unknown> {
  const changed = keys.flatMap((key) => {
    const item = map(value[key], key);

    return item === value[key] ? [] : [[key, item] as const];
  });

  return changed.length > 0 ? { ...value, ...Object.fromEntries(changed) } : value;
}

// The items of an array mapped in order, the array itself where none changed.
function mapArray(value: unknown[], map: (item: unknown, index: number) => unknown): unknown[] {
  const mapped = value.map(map);

  return mapped.some((item, i) => item !== value[i]) ? mapped : value;
}

/** The assets and references an entry's data points at, whatever the root of its schema is. */
export function dataLeaves(
  schema: FieldSchema | null | undefined,
  data: Record<string, unknown>,
): ResolvableLeaf[] {
  return schema ? collectResolvableLeaves(schema, data) : [];
}
