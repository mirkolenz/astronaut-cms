/** A value as text: a string as it is, anything else as indented JSON. */
export function formatJson(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
}

/** Whether two values have the same JSON, so that key order matters and `undefined` is left out. */
export const sameJson = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);
