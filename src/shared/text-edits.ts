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
