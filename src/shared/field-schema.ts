/**
 * Serializable form-field description shared by the Node integration and the browser admin, so no
 * live Zod instance crosses the boundary. A pure contract of types and marker keys, free of any Zod import.
 */

export interface FieldMods {
  /** Field may be absent from its parent object (Zod `.optional()`). */
  optional?: boolean;
  /** Field accepts an explicit `null` (Zod `.nullable()`). */
  nullable?: boolean;
  /** Default value from Zod `.default()`, used when the value is missing. */
  default?: unknown;
  /** Set by Zod `.catch()`: the field accepts anything, since the real schema repairs what it cannot parse. */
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

export type RichTextMode = "inline" | "block";

// Declarative checks lower losslessly, while `.refine()` and `.transform()` predicates cannot be serialized.
export type FieldSchema = FieldMods &
  FieldMeta &
  (
    | {
        type: "string";
        /** `url` is `z.url()`, `link` the CMS `link()` helper, which also takes a relative URL, and `anchor` an element id a link may target. */
        format?: "email" | "url" | "link" | "anchor";
        richText?: RichTextMode;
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
        /** Astro's collection `image()` and the CMS's `imagePath()` take repository files only. */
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
        /** A `localized()` value, one field per content language. */
        localized?: true;
      }
    | { type: "record"; value: FieldSchema }
    // `discriminator` is present only for discriminated unions; a plain union
    // omits it and is rendered/explained by its variants alone.
    | { type: "union"; discriminator?: string; variants: FieldSchema[] }
    | { type: "unknown" }
  );

/** The serializable half of a component definition, which the shared MDX walk and the build take rather than the admin's React refs. */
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

/** Whether a value has to be written, which no optional, null, `.default()` or `.catch()` fallback demands. */
export function isRequired(field: FieldSchema): boolean {
  return !field.optional && !field.nullable && field.default === undefined && !field.catch;
}

/** Whether a list has a first item, which a Zod enum or tuple needs to be built from it. */
export const nonEmpty = <T>(list: readonly T[]): list is [T, ...T[]] => list.length > 0;

/** A plain object, as opposed to an array, a date or a primitive. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

/** Returns the field map of an object schema, or `undefined` for any other type. */
export function objectShape(
  schema: FieldSchema | null | undefined,
): Record<string, FieldSchema> | undefined {
  return schema?.type === "object" ? schema.shape : undefined;
}

// Zod `.meta()` keys that tag a string field, written by `cms-markers.ts` and read back by `zod-to-field.ts`.
/** `true` for an image from either library, `"repo"` for one from the repository alone. */
export const CMS_IMAGE = "x-cms-image";
export const CMS_FILE = "x-cms-file";
export const CMS_REFERENCE = "x-cms-reference";
export const CMS_LINK = "x-cms-link";
export const CMS_ANCHOR = "x-cms-anchor";
export const CMS_RICH_TEXT = "x-cms-rich-text";
/** Tags a record as one value per content language, see `localized()`. */
export const CMS_LOCALIZED = "x-cms-localized";

export const CMS_MARKERS = [
  CMS_IMAGE,
  CMS_FILE,
  CMS_REFERENCE,
  CMS_LINK,
  CMS_ANCHOR,
  CMS_RICH_TEXT,
  CMS_LOCALIZED,
] as const;
