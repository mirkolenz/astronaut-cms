import { parseContent, parseMultiEntryFile } from "@/shared/content-parser";
import { isRecord, objectShape, type FieldSchema } from "@/shared/field-schema";
import { formatJson, sameJson } from "@/shared/json";
import {
  dataFormatOf,
  entryTitle,
  globEntry,
  type ChangeDetail,
  type CollectionManifest,
} from "@/shared/types";

export interface FieldEdit {
  record?: string;
  field?: string;
  label?: string;
  order?: boolean;
  /** A boolean as it is, for the admin to word. */
  before?: string | boolean;
  after?: string | boolean;
}

type Values = Record<string, unknown>;

const reviewValue = (value: unknown) =>
  value === undefined ? undefined : typeof value === "boolean" ? value : formatJson(value);

function compareFields(
  a: Values,
  b: Values,
  shape: ReturnType<typeof objectShape>,
  record?: string,
): FieldEdit[] {
  const fields: FieldEdit[] = [];

  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const left = Object.hasOwn(a, field) ? a[field] : undefined;
    const right = Object.hasOwn(b, field) ? b[field] : undefined;

    if (sameJson(left, right)) continue;

    fields.push({
      record,
      field,
      label: shape?.[field]?.label,
      before: reviewValue(left),
      after: reviewValue(right),
    });
  }

  return fields;
}

function compareRecords(
  a: Map<string, Values>,
  b: Map<string, Values>,
  schema: FieldSchema | null,
) {
  const shape = objectShape(schema);
  const fields = [...new Set([...a.keys(), ...b.keys()])].flatMap((id) =>
    compareFields(a.get(id) ?? {}, b.get(id) ?? {}, shape, id),
  );
  const oldOrder = [...a.keys()].filter((id) => b.has(id));
  const newOrder = [...b.keys()].filter((id) => a.has(id));

  if (!sameJson(oldOrder, newOrder)) {
    fields.push({ order: true, before: oldOrder.join("\n"), after: newOrder.join("\n") });
  }

  return fields;
}

/** Summaries are optional. The original, unprocessed versions always accompany them. */
export function reviewChange(
  collections: CollectionManifest,
  path: string,
  detail: ChangeDetail,
): ChangeDetail & { fields: FieldEdit[]; title?: string } {
  const before = detail.before?.text;
  const after = detail.after?.text;
  const source = { ...detail, fields: [] };

  if ((detail.before && before === undefined) || (detail.after && after === undefined)) {
    return source;
  }

  try {
    for (const col of Object.values(collections)) {
      if (col.loaderType === "file" && col.loaderFileName === path) {
        const format = dataFormatOf(path);

        if (!format) return source;

        const read = (text?: string) =>
          text === undefined
            ? new Map<string, Values>()
            : parseMultiEntryFile(text, format).entries;

        return { ...detail, fields: compareRecords(read(before), read(after), col.schema) };
      }

      if (col.loaderType !== "glob") continue;

      const entry = globEntry(col, path);

      if (!entry) continue;

      const a = before === undefined ? undefined : parseContent(before, entry.format);
      const b = after === undefined ? undefined : parseContent(after, entry.format);

      if ((a && !isRecord(a.data)) || (b && !isRecord(b.data))) return source;

      const fields = compareFields(a?.data ?? {}, b?.data ?? {}, objectShape(col.schema));
      const title = entryTitle(b?.data, col) ?? entryTitle(a?.data, col);

      if ((a?.body ?? "") !== (b?.body ?? "")) fields.push({ before: a?.body, after: b?.body });

      return {
        ...detail,
        fields,
        title: fields.some((edit) => edit.after === title) ? undefined : title,
      };
    }
  } catch {
    // Invalid content can still be inspected as plain text.
  }

  return source;
}
