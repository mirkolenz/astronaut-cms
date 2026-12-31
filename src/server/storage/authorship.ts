/**
 * Every draft commit records in its trailers whether the assistant made it and which paths it wrote.
 * Publishing asks to open every change unless only editors' commits wrote it.
 */
import type { FileChange } from "@/shared/types";

const AUTHOR = "Astronaut-Author";
const FILE = "Astronaut-File";
/** Where the file of the trailer above it was moved or copied from. */
const ORIGIN = "Astronaut-Origin";

/** A path a commit writes, and the one whose history it takes over, being moved or copied from there. */
export interface Touched {
  path: string;
  from?: string;
}

interface CommitRecord {
  assistant: boolean;
  touched: Touched[];
}

/** A move writes both its ends, the destination taking over the source's history. */
export const touchedByWrites = (writes: readonly Touched[]): Touched[] =>
  writes.flatMap(({ path, from }) =>
    from === undefined ? [{ path }] : [{ path, from }, { path: from }],
  );

/** The message with `record` as its trailers. Subject and quoted paths are one line each, so no name in them can pose as one. */
export function commitMessage(subject: string, { assistant, touched }: CommitRecord): string {
  const trailers = [
    `${AUTHOR}: ${assistant ? "assistant" : "editor"}`,
    ...touched.flatMap(({ path, from }) => [
      `${FILE}: ${JSON.stringify(path)}`,
      ...(from === undefined ? [] : [`${ORIGIN}: ${JSON.stringify(from)}`]),
    ]),
  ];

  return `${subject.replaceAll("\n", " ")}\n\n${trailers.join("\n")}`;
}

/** The record a commit carries, undefined for one the CMS did not make or cannot read. */
function readRecord(message: string): CommitRecord | undefined {
  const [author, ...lines] = message.trimEnd().split("\n\n").at(-1)?.split("\n") ?? [];
  const assistant = author === `${AUTHOR}: assistant`;

  if (!assistant && author !== `${AUTHOR}: editor`) return undefined;

  const touched: Touched[] = [];

  try {
    for (const line of lines) {
      const separator = line.indexOf(": ");
      const key = line.slice(0, separator);
      const path: unknown = JSON.parse(line.slice(separator + 2));
      const last = touched.at(-1);

      if (typeof path !== "string") return undefined;

      if (key === FILE) touched.push({ path });
      else if (key === ORIGIN && last && last.from === undefined) last.from = path;
      else return undefined;
    }
  } catch {
    return undefined;
  }

  return { assistant, touched };
}

/**
 * The paths only editors wrote, folded from the commit messages oldest first, a path the assistant once wrote staying its own.
 * None where the list is missing or one of its commits has no record.
 */
function editorPaths(messages: readonly string[] | undefined): Set<string> {
  const records = messages?.map(readRecord);

  if (!records?.every((record) => record !== undefined)) return new Set();

  const written = new Set<string>();
  const assisted = new Set<string>();

  for (const { assistant, touched } of records) {
    for (const { path, from } of touched) {
      written.add(path);

      if (assistant || (from !== undefined && assisted.has(from))) assisted.add(path);
    }
  }

  return written.difference(assisted);
}

/** Flags the changes an editor already saw while making them. */
export function markPreReviewed(
  changes: readonly FileChange[],
  messages: readonly string[] | undefined,
): FileChange[] {
  const human = editorPaths(messages);

  return changes.map((change) =>
    human.has(change.path) && (change.previousPath === undefined || human.has(change.previousPath))
      ? { ...change, preReviewed: true }
      : change,
  );
}
