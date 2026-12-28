/** The columns a printed line may take, as Oxfmt has them. */
export const PRINT_WIDTH = 100;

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

/** `text` without its last line break. */
export const chomp = (text: string): string => (text.endsWith("\n") ? text.slice(0, -1) : text);

/** Whether a line has nothing but the spaces and tabs that Markdown and YAML ignore. */
export const isBlank = (line: string): boolean => !/[^ \t]/.test(line);

/** A body without the blank lines around it, and with the indentation of its first line. */
export function trimBody(body: string): string {
  const lines = toLf(body).split("\n");
  const first = lines.findIndex((line) => !isBlank(line));

  return first === -1
    ? ""
    : lines.slice(first, lines.findLastIndex((line) => !isBlank(line)) + 1).join("\n");
}
