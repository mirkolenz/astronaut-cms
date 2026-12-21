/** A replacement of the text between two offsets. */
export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/** `text` with every edit applied, which must not overlap. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let result = "";
  let offset = 0;

  for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
    result += text.slice(offset, edit.start) + edit.text;
    offset = edit.end;
  }

  return result + text.slice(offset);
}

export const toLf = (text: string): string => text.replaceAll("\r\n", "\n");

/** A body without the blank lines around it, and with the indentation of its first line. */
export function trimBody(body: string): string {
  const lines = toLf(body).split("\n");
  const content = (line: string) => /[^ \t]/.test(line);

  const first = lines.findIndex(content);

  return first === -1 ? "" : lines.slice(first, lines.findLastIndex(content) + 1).join("\n");
}
