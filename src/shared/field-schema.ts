/**
 * Serializable form-field description shared between the Node integration and
 * the browser admin. Zod schemas are introspected once (in Node for content
 * collections, in the browser for CMS component props) and lowered into this
 * plain, JSON-serializable shape via `zodToFieldSchema` (see `zod-to-field.ts`).
 * The admin form renderer consumes `FieldSchema` exclusively, so no live Zod
 * instance ever has to cross the Node/browser boundary.
 *
 * This module is the pure contract: types plus the marker keys, free of any Zod
 * import so it stays trivially usable from both Node and the browser.
 */

export interface FieldMods {
  /** Field may be absent from its parent object (Zod `.optional()`). */
  optional?: boolean;
  /** Field accepts an explicit `null` (Zod `.nullable()`). */
  nullable?: boolean;
  /** Default value from Zod `.default()`, used when the value is missing. */
  default?: unknown;
  /**
   * Set by Zod `.catch()`: the field accepts anything, because the real schema
   * repairs what it cannot parse rather than rejecting it. Only that fact is
   * recorded. The CMS never reads the fallback value, and reading it would mean
   * running the author's catch handler against a fabricated parse failure.
   */
  catch?: true;
}

/** How the form presents a field, read from Zod `.meta()`. */
export interface FieldMeta {
  /** `.meta({ title })`, shown in place of the humanized key. */
  label?: string;
  /** `.meta({ description })` or `.describe()`, shown below the label. */
  description?: string;
  /** `.meta({ group })`, the collapsible section the field is listed in. */
  group?: string;
  /** `.meta({ multiline: true })`, a text field edited in a textarea. */
  multiline?: true;
  /** `.meta({ labels })`, what an enum shows for each option, keyed by the option. */
  labels?: Record<string, string>;
}

// Declarative Zod checks that lower losslessly (a serializable number / string /
// regex source). Capturing them keeps the browser-reconstructed validator as
// faithful as possible without shipping the original schema. Arbitrary
// `.refine()` / `.transform()` predicates are functions and cannot be serialized,
// so they remain the one residual gap.
export type FieldSchema = FieldMods &
  FieldMeta &
  (
    | {
        type: "string";
        /**
         * `url` is `z.url()`, `link` the CMS `link()` helper, which also takes a
         * relative URL, `anchor` its `anchor()`, an element id a link may target,
         * and `markdown` its `inlineMarkdown()`, rendered to HTML when parsed.
         */
        format?: "email" | "url" | "link" | "anchor" | "markdown";
        minLength?: number;
        maxLength?: number;
        /** Every regex the string has to match, as `RegExp` source and flags. */
        patterns?: { source: string; flags: string }[];
      }
    | {
        type: "number";
        integer?: boolean;
        min?: number;
        max?: number;
        exclusiveMin?: number;
        exclusiveMax?: number;
        multipleOf?: number;
      }
    | { type: "boolean" }
    | { type: "date" }
    | { type: "enum"; options: Array<string | number | boolean | null> }
    | { type: "literal"; value: string | number | boolean | null }
    | {
        type: "image";
        /**
         * Only repository files: astro's own collection `image()`, which types its
         * value as imported `ImageMetadata`. `libraryImage(image)` and a
         * component's `image()` take either library.
         */
        repoOnly?: true;
      }
    | { type: "file" }
    | { type: "reference"; collection: string }
    | { type: "array"; element: FieldSchema; minItems?: number; maxItems?: number }
    | { type: "tuple"; items: FieldSchema[] }
    | {
        type: "object";
        shape: Record<string, FieldSchema>;
        /** Whether a key outside `shape` is refused, as by `z.strictObject`. */
        strict?: true;
        /** A `localized()` value, one field per content language, edited in tabs. */
        localized?: true;
      }
    | { type: "record"; value: FieldSchema }
    // `discriminator` is present only for discriminated unions; a plain union
    // omits it and is rendered/explained by its variants alone.
    | { type: "union"; discriminator?: string; variants: FieldSchema[] }
    | { type: "unknown" }
  );

/**
 * The serializable half of a CMS component definition: its lowered prop schema
 * and what may nest inside it. `cms.config`'s live definitions add the admin's
 * React refs (`icon`, `editor`) on top of this, which is why the shared MDX walk
 * and the build take this narrower shape and never the admin's.
 */
export interface ComponentSchema {
  props: FieldSchema;
  children?: "markdown" | Record<string, this>;
}

export type ComponentSchemaMap = Record<string, ComponentSchema>;

/** A component as the admin presents it to an editor, and the tool catalog to an agent. */
export interface DescribedComponent extends ComponentSchema {
  /** `text` is written within a line of text, `flow` on lines of its own. */
  kind: "flow" | "text";
  label: string;
  description: string | null;
  /** The prop that names an instance, such as its title. */
  summary: string | null;
  /** The collections whose entries the component renders. */
  collections: string[];
}

/**
 * Whether a value has to be written for this field. Every modifier that supplies
 * one of its own answers no: an absent optional, an explicit null, a `.default()`
 * and a `.catch()` fallback all satisfy the real schema, so demanding a value
 * would refuse content the site itself accepts.
 */
export function isRequired(field: FieldSchema): boolean {
  return !field.optional && !field.nullable && field.default === undefined && !field.catch;
}

/** A plain object, as opposed to an array, a date or a primitive. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

/** Returns the field map of an object schema, or `undefined` for any other type. */
export function objectShape(
  schema: FieldSchema | null | undefined,
): Record<string, FieldSchema> | undefined {
  return schema?.type === "object" ? schema.shape : undefined;
}

// Zod `.meta()` keys that tag a string field as a CMS asset / cross-reference.
// Writers (see `cms-markers.ts`) tag with these keys; `zod-to-field.ts` reads
// them back when lowering a schema.
/** `true` for an image from either library, `"repo"` for one from the repository alone. */
export const CMS_IMAGE = "x-cms-image";
export const CMS_FILE = "x-cms-file";
export const CMS_REFERENCE = "x-cms-reference";
export const CMS_LINK = "x-cms-link";
export const CMS_ANCHOR = "x-cms-anchor";
export const CMS_MARKDOWN = "x-cms-markdown";
/** Tags a record as one value per content language, see `localized()`. */
export const CMS_LOCALIZED = "x-cms-localized";

export const CMS_MARKERS = [
  CMS_IMAGE,
  CMS_FILE,
  CMS_REFERENCE,
  CMS_LINK,
  CMS_ANCHOR,
  CMS_MARKDOWN,
  CMS_LOCALIZED,
] as const;
