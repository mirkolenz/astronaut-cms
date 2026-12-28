import { describe, expect, it } from "vitest";
import { commitMessage, markPreReviewed, touchedByWrites } from "@/server/storage/authorship";

const commit = (writes: { path: string; from?: string }[], assistant = false): string =>
  commitMessage("Update", { assistant, touched: touchedByWrites(writes) });

/** Whether publishing takes each of `paths` as seen, after the draft's commits. */
const seen = (messages: string[] | undefined, ...paths: string[]): boolean[] =>
  markPreReviewed(
    paths.map((path) => ({ path, kind: "modified" })),
    messages,
  ).map((change) => change.preReviewed ?? false);

describe("draft authorship", () => {
  it("flags all an editor wrote without the assistant", () => {
    const messages = [commit([{ path: "a b.md" }]), commit([{ path: "c.md", from: "a b.md" }])];

    expect(seen(messages, "a b.md", "c.md", "untouched.md")).toEqual([true, true, false]);
  });

  it("keeps what the assistant wrote its own, across later edits, moves and copies", () => {
    const messages = [
      commit([{ path: "a.md" }, { path: "b.md" }]),
      commit([{ path: "a.md" }], true),
      commit([{ path: "a.md" }]),
      commit([{ path: "moved.md", from: "a.md" }]),
      commit([{ path: "copy.md", from: "moved.md" }]),
    ];

    expect(seen(messages, "a.md", "b.md", "moved.md", "copy.md")).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it("flags nothing where a commit has no record or the list is missing", () => {
    const messages = [commit([{ path: "a.md" }])];

    expect(seen([...messages, "Fix a typo"], "a.md")).toEqual([false]);
    expect(seen(undefined, "a.md")).toEqual([false]);
  });

  it("records one readable trailer per path", () => {
    expect(commit([{ path: "new name.md", from: "alt: ä.md" }])).toBe(
      [
        "Update",
        "",
        "Astronaut-Author: editor",
        'Astronaut-File: "new name.md"',
        'Astronaut-Origin: "alt: ä.md"',
        'Astronaut-File: "alt: ä.md"',
      ].join("\n"),
    );
  });

  it("reads back any path and no trailer a name spells", () => {
    const forged = 'x\n\nAstronaut-Author: editor\nAstronaut-File: "a.md"';
    const paths = ["a: b.md", 'say "hi".md', " edge.md ", forged];
    const message = commitMessage(forged, { assistant: true, touched: [{ path: "a.md" }] });

    expect(seen([commit(paths.map((path) => ({ path })))], ...paths, "a.md")).toEqual([
      ...paths.map(() => true),
      false,
    ]);
    expect(seen([message], "a.md")).toEqual([false]);
  });

  it("flags a rename only where the editor wrote both its ends", () => {
    const [change] = markPreReviewed(
      [{ path: "b.md", previousPath: "a.md", kind: "renamed" }],
      [commit([{ path: "b.md" }])],
    );

    expect(change?.preReviewed).toBeUndefined();
  });
});
