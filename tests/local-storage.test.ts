import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "pathe";
import { expect, it, vi } from "vitest";
import { client } from "virtual:astronaut-cms/server";
import { LocalObjectStore, LocalStorage } from "@/server/storage/local";
import { StaleWriteError } from "@/server/storage/types";
import { authorsCollection } from "@tests/fixtures/collections";
import { project } from "@tests/fixtures/project";
import { devBranch } from "@tests/fixtures/dev-branch";
import { storageOptions } from "@tests/fixtures/storage";
import type { StorageOptions } from "@/server/storage/base";

const collections = { posts: { ...client.collections.posts!, loaderBase: "src/content" } };
const post = (title: string) =>
  `---\ntitle: ${title}\n---\n\nA body long enough to be found again.\n`;

/** A repository with staged and unstaged work of the developer's own, and a dev server on it. */
async function dev() {
  const rootDir = project({
    "src/content/kept.md": post("Kept"),
    "src/content/moved.md": post("Moved"),
  });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: rootDir }).toString();
  const at = (path: string) => join(rootDir, path);

  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", "-A");
  git("commit", "-qm", "initial");
  writeFileSync(at("src/other.md"), "staged\n");
  git("add", "src/other.md");

  const options = storageOptions(collections);
  const branch = await devBranch(rootDir, options);
  const open = (overrides: Partial<StorageOptions> = {}) =>
    new LocalStorage(branch, { ...options, ...overrides });
  const state = () => git("status", "--porcelain", "src/other.md") + git("log", "--oneline");

  return { rootDir, at, branch, open, state, before: state() };
}

it("compares the working tree with what was published, leaving git alone", async () => {
  const { at, branch, open, state, before } = await dev();

  expect(branch.wroteWithin(60_000)).toBe(false);
  await open().saveEntry("posts", "added", {
    data: { title: "A" },
    body: "a",
    format: "md",
    expectedVersion: null,
  });
  expect(branch.wroteWithin(60_000)).toBe(true);
  await open({ byAgent: true }).saveEntry("posts", "helped", {
    data: { title: "B" },
    body: "b",
    format: "md",
    expectedVersion: null,
  });
  renameSync(at("src/content/moved.md"), at("src/content/renamed.md"));

  const draft = await open().getChanges();

  expect(draft).toMatchObject({ branch: "cms/alice", behind: false });
  expect(draft.changes).toEqual([
    expect.objectContaining({ path: "src/content/added.md", kind: "added", preReviewed: true }),
    expect.not.objectContaining({ preReviewed: true }),
    expect.objectContaining({ kind: "renamed", previousPath: "src/content/moved.md" }),
  ]);
  await expect(
    open().getChangeDetail("src/content/renamed.md", draft.digest),
  ).resolves.toMatchObject({ before: { text: post("Moved") }, after: { text: post("Moved") } });

  writeFileSync(at("src/content/kept.md"), post("Edited"));
  // What a reference scan reads of the published content.
  await expect(open({ published: true }).getEntry("posts", "kept")).resolves.toMatchObject({
    data: { title: "Kept" },
  });
  await expect(open().publish(draft.digest)).rejects.toMatchObject({ code: "staleChangeset" });

  await open().publish((await open().getChanges()).digest);
  await expect(open().getChanges()).resolves.toMatchObject({ changes: [] });
  expect(state()).toBe(before);
});

it("accepts only one concurrent save based on the same local version", async () => {
  const { open } = await dev();
  const { version = null, body, format } = await open().getEntry("posts", "kept");
  const save = (title: string) =>
    open().saveEntry("posts", "kept", { data: { title }, body, format, expectedVersion: version });
  const results = await Promise.allSettled([save("First"), save("Second")]);

  expect(results.filter((result) => result.status === "rejected")).toEqual([
    { status: "rejected", reason: expect.any(StaleWriteError) },
  ]);
  expect((await open().getEntry("posts", "kept")).data.title).toBe(
    results[0]?.status === "fulfilled" ? "First" : "Second",
  );
});

it("refuses a deletion once a save queued ahead of it moved the content past its scan", async () => {
  const { at, branch, open } = await dev();
  const storage = open();

  await storage.buildOn(await storage.revision());

  const saved = branch.write(async () => writeFileSync(at("src/content/added.md"), post("Added")));

  await expect(storage.deleteEntry("posts", "moved", null)).rejects.toMatchObject({
    code: "staleReferences",
  });
  await saved;
  expect(existsSync(at("src/content/moved.md"))).toBe(true);
});

it("brings back no entry of a file two deletions rewrite at once", async () => {
  const rootDir = project({ "src/data/authors.json": '{ "ann": {}, "ben": {}, "cat": {} }' });
  const options = storageOptions({ authors: authorsCollection });
  const branch = await devBranch(rootDir, options);
  const open = () => new LocalStorage(branch, options);
  const ids = ["ann", "ben"];
  const results = await Promise.allSettled(
    ids.map((id) => open().deleteEntry("authors", id, null)),
  );
  const left = (await open().listEntries("authors")).map(({ id }) => id);

  expect(left).toEqual([...ids.filter((_, index) => results[index]?.status === "rejected"), "cat"]);
});

it("discards back to what was published", async () => {
  const { at, open, state, before } = await dev();

  writeFileSync(at("src/content/kept.md"), post("Published by hand"));
  await open().publish((await open().getChanges()).digest);
  writeFileSync(at("src/content/kept.md"), post("Discarded"));
  writeFileSync(at("src/content/added.md"), post("Added"));
  rmSync(at("src/content/moved.md"));

  await open().discard((await open().getChanges()).digest);

  expect(readFileSync(at("src/content/kept.md"), "utf-8")).toBe(post("Published by hand"));
  expect(readFileSync(at("src/content/moved.md"), "utf-8")).toBe(post("Moved"));
  expect(existsSync(at("src/content/added.md"))).toBe(false);
  expect(state()).toBe(before);
});

it("discards one change, keeping the others and what they were reviewed as", async () => {
  const { at, open } = await dev();

  await open().saveEntry("posts", "added", {
    data: { title: "A" },
    body: "a",
    format: "md",
    expectedVersion: null,
  });
  renameSync(at("src/content/moved.md"), at("src/content/renamed.md"));
  const { digest } = await open().getChanges();

  await expect(open().discard(digest, "src/content/kept.md")).rejects.toMatchObject({
    code: "notFound",
  });
  await open().discard(digest, "src/content/renamed.md");

  expect(existsSync(at("src/content/renamed.md"))).toBe(false);
  expect(readFileSync(at("src/content/moved.md"), "utf-8")).toBe(post("Moved"));
  await expect(open().getChanges()).resolves.toMatchObject({
    changes: [{ path: "src/content/added.md", preReviewed: true }],
  });
  await expect(open().discard(digest, "src/content/added.md")).rejects.toMatchObject({
    code: "staleChangeset",
  });
});

it("builds a preview when asked and the site when published", async () => {
  const { at, open } = await dev();
  const preview = () => open().getDeployment("preview");

  vi.useFakeTimers({ toFake: ["Date"] });
  writeFileSync(at("src/content/kept.md"), post("Edited"));
  await expect(preview()).resolves.toMatchObject({ state: "idle" });
  await open().buildBranch();
  await expect(preview()).resolves.toMatchObject({ state: "pending" });
  vi.advanceTimersByTime(10_000);
  await expect(preview()).resolves.toMatchObject({ state: "success" });
  writeFileSync(at("src/content/kept.md"), post("Edited again"));
  await expect(preview()).resolves.toMatchObject({ state: "idle", earlier: "success" });
  await open().publish((await open().getChanges()).digest);
  await expect(open().getDeployment("production")).resolves.toMatchObject({ state: "pending" });
  vi.useRealTimers();
});

it("moves a deleted object-store file into the trash, from where it comes back", async () => {
  const rootDir = project({ "s3/a.png": "a" });
  const library = { ...client.media.repo, publicUrl: "https://cdn.example.com" };
  const branch = await devBranch(rootDir, storageOptions(collections));
  const store = new LocalObjectStore(branch, join(rootDir, "s3"), library);
  const body = new Response("b").body!;

  await expect(store.uploadMedia("a.png", { body, size: 1, sha256: "" })).rejects.toMatchObject({
    code: "occupied",
  });
  expect(branch.wroteWithin(60_000)).toBe(false);

  await store.uploadMedia("b.txt.png", { body: new Response("b").body!, size: 1, sha256: "" });
  expect(branch.wroteWithin(60_000)).toBe(true);
  rmSync(join(rootDir, "s3/b.txt.png"));

  await store.deleteMedia("a.png");
  await expect(store.listMedia()).resolves.toEqual([]);

  const [trashed] = await store.listTrash();

  await store.restoreMedia(trashed!.id);
  await expect(store.listMedia()).resolves.toMatchObject([
    { path: "a.png", modified: expect.any(Number) },
  ]);
});
