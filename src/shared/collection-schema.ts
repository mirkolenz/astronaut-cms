import { z } from "astro/zod";
import {
  collectionFormats,
  type CollectionManifest,
  type CollectionManifestEntry,
  type EntryFormat,
} from "@/shared/types";
import type { FieldSchema } from "@/shared/field-schema";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { zodDiagnostics, type Diagnostic } from "@/shared/diagnostics";
import { weakMemo } from "@/shared/memo";

/**
 * Collection-shaped Zod schemas, built on the shared {@link fieldSchemaToZod}
 * reconstruction: the full frontmatter schema for an overwrite, the all-optional
 * one for a patch, and the small helpers the editor and the agent tools need
 * around them.
 */

/**
 * The names a collection may be called, as a schema. The set is fixed at build
 * time, so an unknown name is refused wherever one is accepted, at the server's
 * operation boundary and in the tools an agent sees, where it is also the list
 * of what exists.
 *
 * Takes the manifest rather than importing it, because this module is reached
 * from the integration, which runs before the virtual module exists.
 */
export function collectionEnum(manifest: CollectionManifest): z.ZodType<string, string> {
  const names = Object.keys(manifest);

  return names.length ? z.enum(names as [string, ...string[]]) : z.never();
}

// In a patch every field is optional (omitted = unchanged) and nullable (null =
// remove); its default is dropped so an omitted field is never silently auto-filled.
function patchField(field: FieldSchema): z.ZodType {
  return fieldSchemaToZod({ ...field, default: undefined })
    .nullable()
    .optional();
}

// Data without a schema is still content, so it is held to the same link policy.
const UNTYPED_DATA: FieldSchema = { type: "record", value: { type: "unknown" } };

type DataSchema = z.ZodType<Record<string, unknown>>;

/** `build` run once per collection schema, which the manifest holds for good. */
function perSchema(
  build: (schema: FieldSchema) => DataSchema,
): (col: CollectionManifestEntry) => DataSchema {
  const derive = weakMemo(build);

  return (col) => derive(col.schema ?? UNTYPED_DATA);
}

/**
 * Full data/frontmatter schema for a collection, as an agent writes it: a
 * complete overwrite, which refuses a top-level key the schema lacks, so a typo
 * is reported rather than dropped. Falls back to a free record, still
 * link-checked, only when the collection declares no schema.
 */
export const collectionDataSchema = perSchema(
  (schema) =>
    fieldSchemaToZod(schema.type === "object" ? { ...schema, strict: true } : schema) as DataSchema,
);

/**
 * Patch schema for a collection, as an agent writes it: every top-level field
 * is optional and nullable, and any other key refused. Falls back to a free
 * record when the collection has no object schema to derive fields from.
 */
export const collectionPatchSchema = perSchema((schema) =>
  schema.type === "object"
    ? z.strictObject(
        Object.fromEntries(
          Object.entries(schema.shape).map(([key, field]) => [key, patchField(field)]),
        ),
      )
    : (fieldSchemaToZod(schema) as DataSchema),
);

/**
 * Starting data for a new entry: the defaults the schema declares and nothing
 * else. Required fields are deliberately left empty. A synthesized value would
 * either be wrong (a reference or asset has to name something that exists) or
 * silently satisfy a check the editor is meant to prompt for.
 */
export function schemaDefaults(
  shape: Record<string, FieldSchema> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(shape ?? {})
      // One refused once written, such as an empty image, takes its place by itself.
      .filter(
        ([, field]) =>
          field.default !== undefined && fieldSchemaToZod(field).safeParse(field.default).success,
      )
      .map(([key, field]) => [key, field.default]),
  );
}

/**
 * Recursively replaces `Date` instances with ISO strings, the form the parsers
 * produce for every other format. Only TOML yields real dates, so an entry read
 * back from storage has to be normalized before it can be checked against the
 * reconstructed (string-based) schema.
 */
function normalizeDates(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();

  if (Array.isArray(value)) return value.map(normalizeDates);

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, v]) => [key, normalizeDates(v)]),
    );
  }

  return value;
}

// CMS checks have their own wording, even when the site installs an error map.
const cmsIssueWords = z.locales.en().localeError;

/** Enum of the file extensions a collection accepts, see {@link collectionFormats}. */
export function collectionFormatEnum(col: CollectionManifestEntry): z.ZodType<EntryFormat> {
  return z.enum(collectionFormats(col) as [EntryFormat, ...EntryFormat[]]);
}

/**
 * The data must satisfy the collection's own schema. Writing an entry that does
 * not is the one CMS mistake the site cannot survive: Astro's content sync
 * throws on it, and the full sync it runs at startup is uncaught, so the dev
 * server exits and will not come back until the file is fixed by hand.
 *
 * The reconstructed schema is never stricter than the original (see
 * `fieldSchemaToZod`) except for links and for empty file names and ids, so this catches
 * every structural violation while blocking nothing else the real schema would
 * have accepted.
 */
export function validateAgainstSchema(
  col: CollectionManifestEntry,
  data: Record<string, unknown>,
): Diagnostic[] {
  const result = fieldSchemaToZod(col.schema ?? UNTYPED_DATA).safeParse(normalizeDates(data), {
    error: cmsIssueWords,
  });

  return result.success ? [] : zodDiagnostics(result.error.issues);
}
