import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  discardChanges,
  managedPaths,
  readChangeDetail,
  readChanges,
} from "@/server/storage/git-changes";
import { changesetDigest } from "@/shared/digest";
import { client } from "virtual:astronaut-cms/server";

// The local backend derives its changeset from `git status`, which collapses a
// directory git has never seen into a single `dir/` record. That record names no
// file, so it can neither be shown nor deleted, which is what these pin down:
// every pending file is listed by name, and discarding restores all of them.

const managed = managedPaths({
  media: client.media,
  collections: { posts: { ...client.collections.posts!, loaderBase: "src/content" } },
});

let rootDir: string;

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: rootDir });
}

function write(path: string, content: string): void {
  const full = join(rootDir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), "astronaut-cms-git-"));
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  write("src/content/post.md", "committed\n");
  git("add", "-A");
  git("commit", "-qm", "initial");
});

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe("git-backed changeset", () => {
  it("names every pending file and discards them all", async () => {
    write("src/content/post.md", "edited\n");
    write("src/content/new.md", "added\n");
    // A directory git has never seen, the case that used to collapse.
    write("src/assets/gallery/photo.svg", "<svg />\n");

    const changes = await readChanges(rootDir, managed);

    expect(changes.map((change) => `${change.path} ${change.kind}`).sort()).toEqual([
      "src/assets/gallery/photo.svg added",
      "src/content/new.md added",
      "src/content/post.md modified",
    ]);

    await discardChanges(rootDir, managed, await changesetDigest(changes));

    expect(await readChanges(rootDir, managed)).toEqual([]);
    expect(readFileSync(join(rootDir, "src/content/post.md"), "utf-8")).toBe("committed\n");
    expect(existsSync(join(rootDir, "src/assets/gallery/photo.svg"))).toBe(false);
  });

  it("restores a deleted file and leaves unmanaged paths alone", async () => {
    rmSync(join(rootDir, "src/content/post.md"));
    write("src/other.md", "not the CMS's\n");
    write("src/content/notes.txt", "private notes\n");
    write("src/assets/logo.ts", "source\n");

    const changes = await readChanges(rootDir, managed);

    expect(changes).toMatchObject([{ path: "src/content/post.md", kind: "deleted" }]);

    await discardChanges(rootDir, managed, await changesetDigest(changes));

    expect(existsSync(join(rootDir, "src/content/post.md"))).toBe(true);
    expect(existsSync(join(rootDir, "src/other.md"))).toBe(true);
    expect(existsSync(join(rootDir, "src/content/notes.txt"))).toBe(true);
    expect(existsSync(join(rootDir, "src/assets/logo.ts"))).toBe(true);
  });

  it("keeps what the developer staged", async () => {
    write("src/content/post.md", "staged\n");
    git("add", "src/content/post.md");

    expect(await readChanges(rootDir, managed)).toEqual([]);

    write("src/content/post.md", "edited\n");
    await discardChanges(
      rootDir,
      managed,
      await changesetDigest(await readChanges(rootDir, managed)),
    );

    expect(readFileSync(join(rootDir, "src/content/post.md"), "utf-8")).toBe("staged\n");
  });

  // A media name is a path, not a pattern, so `a[1].svg` never stands for `a1.svg`.
  it("matches paths literally", async () => {
    write("src/assets/a1.svg", "one\n");
    write("src/assets/a[1].svg", "bracket\n");
    git("add", "-A");
    git("commit", "-qm", "brackets");
    write("src/assets/a1.svg", "one edited\n");
    write("src/assets/a[1].svg", "bracket edited\n");

    const changes = await readChanges(rootDir, managed);
    const digest = await changesetDigest(changes);
    await expect(
      readChangeDetail(rootDir, managed, "src/assets/a[1].svg", digest),
    ).resolves.toMatchObject({
      before: { text: "bracket\n" },
      after: { text: "bracket edited\n" },
    });

    await discardChanges(rootDir, managed, digest);
  });

  it("reads the staged and working-tree text and refuses to discard a newer edit", async () => {
    const path = "src/content/post.md";
    write(path, "reviewed draft\n");
    const digest = await changesetDigest(await readChanges(rootDir, managed));

    expect(await readChangeDetail(rootDir, managed, path, digest)).toMatchObject({
      before: { text: "staged\n", size: 7 },
      after: { text: "reviewed draft\n", size: 15 },
    });

    write(path, "newer draft\n");
    await expect(discardChanges(rootDir, managed, digest)).rejects.toMatchObject({
      code: "staleChangeset",
    });
    expect(readFileSync(join(rootDir, path), "utf-8")).toBe("newer draft\n");
    await discardChanges(
      rootDir,
      managed,
      await changesetDigest(await readChanges(rootDir, managed)),
    );
  });

  it("reports nothing pending outside a repository", async () => {
    const outside = mkdtempSync(join(tmpdir(), "astronaut-cms-nogit-"));

    try {
      expect(await readChanges(outside, managed)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
