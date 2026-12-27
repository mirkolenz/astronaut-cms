import i18n from "i18next";
import type { z } from "astro/zod";
import { diagnosticPath, formatPath } from "@/shared/diagnostics";
import { isRecord, isRequired, type FieldSchema } from "@/shared/field-schema";
import { contentDate, isDateText } from "@/shared/validation";
import type { FileEntryLayout } from "@/shared/types";
import type { FormValues } from "@/client/stores/page-store";
import { activeVariant, fieldSchemaToZod } from "@/shared/field-to-zod";
import { weakMemo } from "@/shared/memo";
import { collectResolvableLeaves } from "@/shared/resolvable-leaves";
import { uniqueName } from "@/shared/paths";
import { toLabel } from "@/shared/labels";

/** A value inside the values of a form, by field names, list indices and record keys. */
export type ValuePath = readonly (string | number)[];

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** Whether a field has no value, as an empty text has none. */
export const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

const TEXT_TYPES: readonly FieldSchema["type"][] = ["string", "date", "image", "file", "reference"];
// The fields whose input shows no value as an empty text.
const SHOWS_EMPTY_TEXT = new Set(TEXT_TYPES);
// The fields whose control shows that they have no value: the text inputs and a few more.
const SHOWS_EMPTY = new Set<FieldSchema["type"]>([...TEXT_TYPES, "number", "enum", "unknown"]);

/** Whether a field's control shows that it has no value, so none needs setting first, as the raw editor of a plain union does. */
export const showsEmpty = (field: FieldSchema): boolean =>
  SHOWS_EMPTY.has(field.type) || (field.type === "union" && field.discriminator === undefined);

/** Whether a field may do without a value, being left out or null. */
export const isUnsettable = (field: FieldSchema): boolean =>
  field.optional === true || field.nullable === true;

/**
 * What a field holds once emptied or cleared: `null` where it may be null, an
 * empty text where a default would take its place, else nothing. Nothing leaves
 * the key out, or is null for an `item` of a list or record, which has to hold
 * something. A required field is then flagged for either.
 */
export function emptyValue(field: FieldSchema, item = false): unknown {
  if (field.nullable || item) return null;

  return field.default !== undefined && SHOWS_EMPTY_TEXT.has(field.type) ? "" : undefined;
}

/** Whether a value has the type a field takes, so that its control can show it. */
export function fitsType(field: FieldSchema, value: unknown): boolean {
  switch (field.type) {
    case "date":
      return typeof value === "string" && isDateText(value);
    case "string":
    case "image":
    case "file":
    case "reference":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "enum":
      return field.options.some((option) => Object.is(option, value));
    case "literal":
      return Object.is(field.value, value);
    case "array":
    case "tuple":
      return Array.isArray(value);
    case "object":
    case "record":
      return isRecord(value);
    case "union":
      return field.discriminator === undefined || isRecord(value);
    default:
      return true;
  }
}

// The items of a list by index, or of a record by key.
const itemsOf = (value: unknown): Map<string | number, unknown> | undefined =>
  Array.isArray(value)
    ? new Map(value.entries())
    : isRecord(value)
      ? new Map(Object.entries(value))
      : undefined;

/**
 * Where the one text or number a change edits is, as typing into a field does,
 * or `undefined` for any other change, such as an item added, removed or moved.
 */
export function editedText(before: unknown, after: unknown): ValuePath | undefined {
  if (typeof after === "string" || typeof after === "number") {
    return isBlank(before) || (typeof before === typeof after && before !== after) ? [] : undefined;
  }

  const [from, to] = [itemsOf(before), itemsOf(after)];

  if (!from || !to || (Array.isArray(after) && from.size !== to.size)) return undefined;
  if ([...from.keys()].some((key) => !to.has(key))) return undefined;

  // An edit keeps what it leaves unchanged, so the one item changed is the one not identical.
  const [only, ...rest] = [...to].filter(([key, item]) => from.get(key) !== item);
  const inner = only && rest.length === 0 ? editedText(from.get(only[0]), only[1]) : undefined;

  return only && inner && [only[0], ...inner];
}

// One schema object per field, so what is derived from it by identity is derived once.
const required = weakMemo((field: FieldSchema): FieldSchema => ({
  ...field,
  optional: false,
  nullable: false,
}));

/** The value a field that may do without one gets once it is set, as if it had to have one. */
export const seedValue = (field: FieldSchema): unknown => getDefaultValue(required(field));

/** What a new record of a file starts with. One in a list holds its id itself, which its schema may ask for. */
export const newRecord = (
  shape: Record<string, FieldSchema>,
  id: string,
  layout: FileEntryLayout | undefined,
): FormValues => (layout === "array" && shape.id?.type === "string" ? { id } : {});

/** A date in another spelling than ISO as an ISO one in the local time zone, in which `Date` reads it. */
function localDate(value: string): string {
  if (!isDateText(value)) return "";

  const date = new Date(value).toTemporalInstant().toZonedDateTimeISO(Temporal.Now.timeZoneId());

  return value.includes(":")
    ? date.toString({ timeZoneName: "never" })
    : date.toPlainDate().toString();
}

/** A date input edits only the date or the wall time up to minutes. */
export function dateInput(value: string) {
  const date = contentDate(value) ?? contentDate(localDate(value));

  if (!date?.isDateTime()) {
    return { type: "date", value: date?.toISOString() ?? "", read: (next: string) => next };
  }

  const timestamp = date.toISOString();

  return {
    type: "datetime-local",
    value: timestamp.slice(0, 16),
    read: (next: string) => next && next + timestamp.slice(16),
  };
}

/**
 * The value a new field starts with: its default, else nothing where it may be
 * left out or its control shows that it has no value, which a required one is
 * then flagged for, else an empty value, such as a switch that is off.
 */
export function getDefaultValue(schema: FieldSchema): unknown {
  // One refused once written, such as an empty image, takes its place by itself.
  if (schema.default !== undefined)
    return isInvalid(schema, schema.default) ? undefined : schema.default;

  if (schema.optional) return undefined;
  if (schema.nullable) return null;

  switch (schema.type) {
    case "boolean":
      return false;
    case "literal":
      return schema.value;
    case "array":
      return [];
    case "tuple":
      return schema.items.map(newItem);
    case "record":
      return {};
    case "object":
      return Object.fromEntries(
        Object.entries(schema.shape)
          .map(([key, field]) => [key, getDefaultValue(field)] as const)
          .filter(([, value]) => value !== undefined),
      );
    case "union":
      return schema.discriminator === undefined ? undefined : newVariant(schema, 0);
    default:
      return undefined;
  }
}

/** What an item of a list or record starts with, null for nothing. */
export const newItem = (field: FieldSchema): unknown => getDefaultValue(field) ?? null;

/** What a union starts with as its variant at `index`, with the tag that tells it apart. */
export function newVariant(
  { discriminator = "", variants }: Extract<FieldSchema, { type: "union" }>,
  index: number,
): unknown {
  const variant = variants[index];

  if (variant?.type !== "object") return variant && getDefaultValue(variant);

  const tag = variant.shape[discriminator];

  return {
    ...(tag?.type === "enum" && { [discriminator]: tag.options[0] }),
    ...asRecord(getDefaultValue(variant)),
  };
}

/**
 * The text that names an object, such as a component or an array item: the
 * `preferred` field when given, else the first required plain text field with a
 * value, else any plain text field with one.
 */
export function textSummary(
  shape: Record<string, FieldSchema>,
  values: Record<string, unknown>,
  preferred?: string | null,
): string | undefined {
  const text = (key: string) => {
    const value = values[key];

    return typeof value === "string" ? value.trim() || undefined : undefined;
  };

  if (preferred) return text(preferred);

  let first: string | undefined;

  for (const [key, field] of Object.entries(shape)) {
    if (field.type !== "string" || field.format || field.richText) continue;

    const value = text(key);

    if (value && isRequired(field)) return value;

    first ??= value;
  }

  return first;
}

/** What a field is called in the form: its `title`, else its key in words. */
export function fieldLabel(key: string, field: FieldSchema): string {
  return field.label ?? toLabel(key);
}

/** The labels of the required fields of `shape` that have no value by `isEmpty`. */
export function missingFields(
  shape: Record<string, FieldSchema>,
  isEmpty: (key: string) => boolean,
): string[] {
  return Object.entries(shape)
    .filter(([key, field]) => isRequired(field) && isEmpty(key))
    .map(([key, field]) => fieldLabel(key, field));
}

// The object schema a value follows, the active variant for a union.
const objectOf = (field: FieldSchema, value: unknown) =>
  field.type === "union" ? activeVariant(field, value) : field;

/** The text that names a structured value, such as an item of a list. */
function valueSummary(field: FieldSchema, value: unknown): string | undefined {
  const object = objectOf(field, value);

  return object?.type === "object" ? textSummary(object.shape, asRecord(value)) : undefined;
}

/** The labels of the required fields a structured value has no value for. */
export function missingValues(field: FieldSchema, value: unknown): string[] {
  const object = objectOf(field, value);
  const values = asRecord(value);

  return object?.type === "object"
    ? missingFields(object.shape, (key) => isBlank(values[key]))
    : [];
}

export function hasLocalizedFields(field: FieldSchema): boolean {
  switch (field.type) {
    case "object":
      return field.localized || Object.values(field.shape).some(hasLocalizedFields);
    case "array":
    case "record":
      return hasLocalizedFields(itemField(field));
    case "tuple":
      return field.items.some(hasLocalizedFields);
    case "union":
      return field.variants.some(hasLocalizedFields);
    default:
      return false;
  }
}

// Whether a field holds other fields, as opposed to a single value.
function isStructured(field: FieldSchema): boolean {
  switch (field.type) {
    case "object":
    case "array":
    case "record":
    case "tuple":
      return true;
    case "union":
      return field.variants.some(isStructured);
    default:
      return false;
  }
}

export type CollectionField = Extract<FieldSchema, { type: "array" | "record" }>;

/** The field as a list or record of structured items, each edited in place as a card. */
export function collectionOf(field: FieldSchema): CollectionField | undefined {
  return (field.type === "array" || field.type === "record") && isStructured(itemField(field))
    ? field
    : undefined;
}

export const itemField = (field: CollectionField): FieldSchema =>
  field.type === "array" ? field.element : field.value;

export type CollectionItem = readonly [key: string | number, value: unknown];

/** The items of a list by index, or of a record by key. */
export function collectionItems(field: CollectionField, value: unknown): CollectionItem[] {
  return field.type === "array"
    ? asArray(value).map((item, index) => [index, item])
    : Object.entries(asRecord(value));
}

export function fromItems(field: CollectionField, items: readonly CollectionItem[]): unknown {
  return field.type === "array" ? items.map(([, item]) => item) : Object.fromEntries(items);
}

/** What an item of a collection is called, see {@link stepLabel}. */
export const itemLabel = (field: CollectionField, [key, value]: CollectionItem): string =>
  stepLabel({ key, field: itemField(field), value, parent: field });

/** The images a value holds, in the order of its fields, such as those of the items of a gallery. */
export const imageValues = (field: FieldSchema, value: unknown): string[] =>
  collectResolvableLeaves(field, value).flatMap((leaf) =>
    leaf.kind === "image" ? [leaf.value] : [],
  );

export interface ItemKey {
  key: string;
  content: string;
}

/**
 * Keys that follow the items of a list through any change, such as a move undone or an edit.
 * An item keeps the key of an equal one, else of the one in its place, else gets a new one,
 * and an unchanged list gives back `before` itself.
 */
export function followKeys(
  before: readonly ItemKey[],
  items: readonly unknown[],
): readonly ItemKey[] {
  const contents = items.map((item) => JSON.stringify(item) ?? "");

  if (contents.length === before.length && contents.every((c, i) => c === before[i]?.content)) {
    return before;
  }

  // An item still in its place keeps its key first, so an edit never hands it to an equal item.
  const kept = contents.map((content, index) =>
    before[index]?.content === content ? index : undefined,
  );
  const taken = new Set(kept);
  const unused = Map.groupBy(
    [...before.keys()].filter((index) => !taken.has(index)),
    (index) => before[index]?.content ?? "",
  );
  const matched = contents.map((content, index) => kept[index] ?? unused.get(content)?.shift());

  for (const index of matched) taken.add(index);

  return contents.map((content, index) => {
    const from = matched[index] ?? (taken.has(index) ? undefined : index);

    return { content, key: (from !== undefined && before[from]?.key) || crypto.randomUUID() };
  });
}

/** A key for a new item of a record, numbered while `name` is taken. */
export const freeKey = (items: readonly CollectionItem[], name: string): string =>
  uniqueName(name, (key) => items.some(([taken]) => taken === key));

export interface FieldStep {
  key: string | number;
  field: FieldSchema;
  value: unknown;
  /** The field holding this one. */
  parent: FieldSchema;
}

export function fieldLocale(steps: FieldStep[]): string | undefined {
  const language = steps.find(({ parent }) => parent.type === "object" && parent.localized)?.key;

  return typeof language === "string" ? language : undefined;
}

// `bare` of values, any record key or list index names a child, and a union is its first variant with one.
function childField(
  parent: FieldSchema,
  value: unknown,
  key: string | number,
  bare: boolean,
): FieldSchema | undefined {
  switch (parent.type) {
    case "object":
      return typeof key === "string" && Object.hasOwn(parent.shape, key)
        ? parent.shape[key]
        : undefined;
    case "record":
      return typeof key === "string" && (bare || Object.hasOwn(asRecord(value), key))
        ? parent.value
        : undefined;
    case "array":
      return typeof key === "number" && (bare || key < asArray(value).length)
        ? parent.element
        : undefined;
    case "tuple":
      return typeof key === "number" ? parent.items[key] : undefined;
    case "union": {
      if (bare) {
        return parent.variants.map((v) => childField(v, value, key, bare)).find(Boolean);
      }

      const variant = activeVariant(parent, value);

      return variant && childField(variant, value, key, bare);
    }
    default:
      return undefined;
  }
}

/** A copy of `root` with the value at `path` replaced, copying only what lies on the way. */
export function setAt(root: unknown, path: ValuePath, value: unknown): unknown {
  const [key, ...rest] = path;

  if (key === undefined) return value;

  if (typeof key === "number")
    return asArray(root).with(key, setAt(asArray(root)[key], rest, value));

  const record = asRecord(root);

  return { ...record, [key]: setAt(record[key], rest, value) };
}

/**
 * The fields along a path through the values of a form, or `undefined` if it leads nowhere.
 * Without values, as far as the schema alone tells.
 */
export function fieldsAlong(
  shape: Record<string, FieldSchema>,
  values: Record<string, unknown> | undefined,
  path: ValuePath,
): FieldStep[] | undefined {
  const steps: FieldStep[] = [];
  let parent: FieldSchema = { type: "object", shape };
  let value: unknown = values;

  for (const key of path) {
    const field = childField(parent, value, key, values === undefined);

    if (!field) return undefined;

    value = typeof key === "number" ? asArray(value)[key] : asRecord(value)[key];
    steps.push({ key, field, value, parent });
    parent = field;
  }

  return steps;
}

/** What a value inside a form is called: a list item by its summary or place, a record item by its key, else by its field. */
export function stepLabel({ key, field, value, parent }: FieldStep): string {
  if (typeof key === "number") {
    return valueSummary(field, value) ?? i18n.t(($) => $.editors.item, { index: String(key + 1) });
  }

  return parent.type === "record" ? key : fieldLabel(key, field);
}

/** What each step along a path into `field` is called, see {@link fieldsAlong}. */
export function pathLabels(
  field: FieldSchema,
  path: ValuePath,
  value?: unknown,
): string[] | undefined {
  const root = value === undefined ? undefined : { "": value };
  const steps = fieldsAlong({ "": field }, root, ["", ...path]);

  return steps?.slice(1).map(stepLabel);
}

/** What a component's prop, or a value inside it, is called, such as "Figure, Alt". */
export const propLabels = (
  component: string,
  prop: string,
  field: FieldSchema,
  path: ValuePath = [],
): string[] => [
  component,
  fieldLabel(prop, field),
  ...(pathLabels(field, path) ?? [formatPath(path)]),
];

export const isInvalid = (field: FieldSchema, value: unknown): boolean =>
  !fieldSchemaToZod(field).safeParse(value).success;

// What to do about an issue, in the words of the admin rather than those of Zod.
function issueText(issue: z.core.$ZodIssue, field: FieldSchema, value: unknown): string {
  if (isBlank(value)) return i18n.t(($) => $.editors.invalid.missing);

  switch (issue.code) {
    case "invalid_type":
      return field.type === "number" && typeof value === "number"
        ? i18n.t(($) => $.editors.invalid.integer)
        : i18n.t(($) => $.editors.wrongType);

    case "invalid_value":
      return i18n.t(($) => $.editors.invalid.option);

    case "too_small": {
      const min = String(issue.minimum);

      if (typeof value === "string") return i18n.t(($) => $.editors.invalid.tooShort, { min });
      if (Array.isArray(value)) return i18n.t(($) => $.editors.invalid.tooFew, { min });

      return issue.inclusive
        ? i18n.t(($) => $.editors.invalid.min, { min })
        : i18n.t(($) => $.editors.invalid.above, { min });
    }

    case "too_big": {
      const max = String(issue.maximum);

      if (typeof value === "string") return i18n.t(($) => $.editors.invalid.tooLong, { max });
      if (Array.isArray(value)) return i18n.t(($) => $.editors.invalid.tooMany, { max });

      return issue.inclusive
        ? i18n.t(($) => $.editors.invalid.max, { max })
        : i18n.t(($) => $.editors.invalid.below, { max });
    }

    case "not_multiple_of":
      return i18n.t(($) => $.editors.invalid.step, { step: String(issue.divisor) });
  }

  if (field.type === "date") return i18n.t(($) => $.editors.invalid.date);
  if (field.type !== "string") return i18n.t(($) => $.editors.invalid.other);
  // The pattern of a text says nothing to an editor, which its description has to.
  if (issue.code === "invalid_format" && issue.format === "regex")
    return i18n.t(($) => $.editors.invalid.pattern);
  if (field.richText) return i18n.t(($) => $.editors.invalid.richText);

  switch (field.format) {
    case "email":
      return i18n.t(($) => $.editors.invalid.email);
    case "url":
      return i18n.t(($) => $.editors.invalid.url);
    case "link":
      return i18n.t(($) => $.editors.linkInvalid);
    case "anchor":
      return i18n.t(($) => $.editors.invalid.anchor);
    default:
      return i18n.t(($) => $.editors.invalid.plainText);
  }
}

/** Why the schema of a field refuses its value, each with the path to what is wrong inside it. */
export function fieldErrors(
  field: FieldSchema,
  value: unknown,
): { path: ValuePath; message: string }[] {
  const issues = fieldSchemaToZod(field).safeParse(value).error?.issues ?? [];

  return issues.map((issue) => {
    const path = diagnosticPath(issue.path);
    const step = fieldsAlong({ "": field }, { "": value }, ["", ...path])?.at(-1);

    // A path to no field, such as to the unknown kind of a union, is about the value itself.
    return step
      ? { path, message: issueText(issue, step.field, step.value) }
      : { path: [], message: issueText(issue, field, value) };
  });
}

/** Why the schema of a field refuses its value itself. What is wrong inside it shows at the fields there. */
export const fieldError = (field: FieldSchema, value: unknown): string | undefined =>
  fieldErrors(field, value).find(({ path }) => path.length === 0)?.message;

/** What a variant of a union is called: the value of its discriminator, else its position. */
export function variantLabel(
  union: Extract<FieldSchema, { type: "union" }>,
  index: number,
): string {
  const variant = union.variants[index];
  const tag =
    union.discriminator && variant?.type === "object"
      ? variant.shape[union.discriminator]
      : undefined;

  return tag?.type === "literal" ? String(tag.value) : String(index);
}

/** A union's value switched to its variant at `index`, keeping the values both variants take alike. */
export function switchVariant(
  union: Extract<FieldSchema, { type: "union" }>,
  value: unknown,
  index: number,
): unknown {
  const variant = union.variants[index];
  const before = activeVariant(union, value);

  if (!variant) return value;

  const next = newVariant(union, index);

  if (variant.type !== "object" || before?.type !== "object" || !isRecord(next)) return next;

  const kept = Object.entries(asRecord(value)).filter(
    ([key]) =>
      key !== union.discriminator &&
      Object.hasOwn(variant.shape, key) &&
      variant.shape[key]?.type === before.shape[key]?.type,
  );

  return { ...next, ...Object.fromEntries(kept) };
}
