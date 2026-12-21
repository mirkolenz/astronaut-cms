/**
 * Every draft commit records in a trailer whether the assistant made it and which paths it wrote.
 * Publishing asks to open every change unless only editors' commits wrote it.
 */
import { z } from "astro/zod";
import type { FileChange } from "@/shared/types";

const TRAILER = "Astronaut-Authorship: ";

const recordSchema = z.object({
  assistant: z.boolean(),
  touched: z.array(z.object({ path: z.string(), from: z.string().optional() })),
});

type CommitRecord = z.infer<typeof recordSchema>;

/** A path a commit writes, and the one whose history it takes over, being moved or copied from there. */
export type Touched = CommitRecord["touched"][number];

/** A move writes both its ends, the destination taking over the source's history. */
export const touchedByWrites = (writes: readonly Touched[]): Touched[] =>
  writes.flatMap(({ path, from }) =>
    from === undefined ? [{ path }] : [{ path, from }, { path: from }],
  );

/** The message with `record` as its trailer. Subject and JSON are one line each, so no name in them can pose as one. */
export function commitMessage(subject: string, record: CommitRecord): string {
  return `${subject.replaceAll("\n", " ")}\n\n${TRAILER}${JSON.stringify(record)}`;
}

/** The record a commit carries, undefined for one the CMS did not make or cannot read. */
function readRecord(message: string): CommitRecord | undefined {
  const line = message.trimEnd().split("\n").at(-1)!;

  if (!line.startsWith(TRAILER)) return undefined;

  try {
    return recordSchema.parse(JSON.parse(line.slice(TRAILER.length)));
  } catch {
    return undefined;
  }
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
