import { diffLines, diffWordsWithSpace } from "diff";

export interface Segment {
  text: string;
  changed: boolean;
}

export type DiffRow =
  | { type: "same" | "added" | "removed"; segments: Segment[] }
  | { type: "gap"; count: number };

const CONTEXT = 3;

// Texts further apart stay uncompared, which bounds the time a large rewrite takes.
const MAX_EDITS = 2000;

const plain = (text: string): Segment[] => [{ text, changed: false }];

/** Both sides of a change, each with the words the other one lacks marked. */
export function diffWords(before: string, after: string) {
  const parts = diffWordsWithSpace(before, after, { maxEditLength: MAX_EDITS });

  if (!parts) return { before: plain(before), after: plain(after) };

  return {
    before: parts.filter((p) => !p.added).map((p) => ({ text: p.value, changed: p.removed })),
    after: parts.filter((p) => !p.removed).map((p) => ({ text: p.value, changed: p.added })),
  };
}

const chomp = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text);

function toRows(type: "same" | "added" | "removed", segments: Segment[]): DiffRow[] {
  const lines: Segment[][] = [[]];

  for (const { text, changed } of segments) {
    for (const [index, piece] of text.split("\n").entries()) {
      if (index) lines.push([]);

      if (piece) lines.at(-1)?.push({ text: piece, changed });
    }
  }

  return lines.map((line) => ({ type, segments: line }));
}

/** A unified diff by lines, unchanged runs collapsed to their context unless `whole`. */
export function diffRows(before: string, after: string, whole = false): DiffRow[] {
  const parts =
    diffLines(before, after, {
      ignoreNewlineAtEof: true,
      stripTrailingCr: true,
      maxEditLength: MAX_EDITS,
    }) ??
    [
      { value: before, removed: true, added: false },
      { value: after, removed: false, added: true },
    ].filter(({ value }) => value);
  const rows: DiffRow[] = [];

  for (const [index, part] of parts.entries()) {
    const text = chomp(part.value);
    const next = parts[index + 1];

    if (part.removed && next?.added) {
      const words = diffWords(text, chomp(next.value));

      rows.push(...toRows("removed", words.before), ...toRows("added", words.after));
    } else if (part.removed) {
      rows.push(...toRows("removed", plain(text)));
    } else if (part.added) {
      // Replacing lines are listed with the ones they replace.
      if (!parts[index - 1]?.removed) rows.push(...toRows("added", plain(text)));
    } else {
      const same = toRows("same", plain(text));
      const head = index ? CONTEXT : 0;
      const tail = next ? CONTEXT : 0;
      const count = same.length - head - tail;

      // A single line takes no more room than the note standing for it.
      if (whole || count < 2) rows.push(...same);
      else rows.push(...same.slice(0, head), { type: "gap", count }, ...same.slice(head + count));
    }
  }

  return rows;
}
