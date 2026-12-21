import { z } from "astro/zod";
import type { CollectionManifest, CollectionManifestEntry } from "@/shared/types";
import type { FieldSchema } from "@/shared/field-schema";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { zodDiagnostics, type Diagnostic } from "@/shared/diagnostics";
import { weakMemo } from "@/shared/memo";

/**
 * The names a collection may be called, as a schema, so an unknown name is
 * refused at the server's operation boundary and listed in the agent's tools.
 * Takes the manifest, since the integration runs before the virtual module exists.
 */
export function collectionEnum(manifest: CollectionManifest): z.ZodType<string, string> {
  const names = Object.keys(manifest);

  return names.length ? z.enum(names as [string, ...string[]]) : z.never();
}

// In a patch every field is optional (omitted = unchanged) and nullable (null = remove),
// and its default is dropped so an omitted field is never auto-filled.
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
 * Full data/frontmatter schema for a collection, as an agent writes it: a complete
 * overwrite that refuses a top-level key the schema lacks. Without a schema it is a link-checked record.
 */
export const collectionDataSchema = perSchema(
  (schema) =>
    fieldSchemaToZod(schema.type === "object" ? { ...schema, strict: true } : schema) as DataSchema,
);

/**
 * Patch schema for a collection, as an agent writes it: every top-level field
 * is optional and nullable, and any other key refused.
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
 * Starting data for a new entry: the defaults the schema declares and nothing else.
 * Required fields stay empty, since a synthesized value would be wrong or silence a prompt.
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

/** Replaces `Date` instances with ISO strings, since only TOML yields real dates and the schema reads strings. */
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

/**
 * The data must satisfy the collection's own schema, since Astro's content sync
 * throws on an entry that does not and the dev server will not come back until
 * the file is fixed by hand. The reconstructed schema is never stricter than the
 * original (see `fieldSchemaToZod`), so this blocks nothing the site would accept.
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
