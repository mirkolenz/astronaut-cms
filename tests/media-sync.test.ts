import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "pathe";
import { describe, expect, it } from "vitest";
import { planSync, syncMedia } from "@/cli/media-sync";
import { listFiles } from "@/server/storage/files";
import type { ObjectStoreLibrary } from "@/server/media";
import { project } from "@tests/fixtures/project";
import type { Root } from "mdast";
import { addDevMediaPlugin, devMediaRewrite } from "@/integration/dev-media";
import { s3Media } from "@tests/fixtures/media";

describe("planSync", () => {
  const source = new Map([
    ["new.png", { size: 1 }],
    ["same.png", { size: 2, md5: "a" }],
    ["changed.png", { size: 2, md5: "b" }],
  ]);
  const target = new Map([
    ["same.png", { size: 2 }],
    ["changed.png", { size: 2, md5: "c" }],
    ["stale.png", { size: 3 }],
  ]);

  // Additive unless asked: a differing file is reported, nothing is deleted,
  // and equal sizes without digests to compare prove nothing.
  it("copies what is missing and leaves the rest", () => {
    expect(planSync(source, target, { overwrite: false, delete: false })).toEqual({
      copy: ["new.png"],
      replace: [],
      conflicts: ["changed.png"],
      unverified: ["same.png"],
      remove: [],
    });
  });

  it("replaces and deletes when asked", () => {
    expect(planSync(source, target, { overwrite: true, delete: true })).toEqual({
      copy: ["new.png"],
      replace: ["changed.png", "same.png"],
      conflicts: [],
      unverified: [],
      remove: ["stale.png"],
    });
  });
});

describe("syncMedia", () => {
  const library = (
    calls: string[],
    download: (path: string) => Promise<ReadableStream<Uint8Array>>,
  ) =>
    ({
      admits: () => true,
      listMedia: async () => [{ path: "a.png", size: 3, version: "" }],
      download,
      deleteMedia: async (path: string) => void calls.push(`delete ${path}`),
    }) as unknown as ObjectStoreLibrary;

  it("lists a symlinked file, which a push must not delete, and skips a dangling link", async () => {
    const root = project({ "media/a.png": "a" });
    const directory = join(root, "media");

    await symlink(join(directory, "a.png"), join(directory, "b.png"));
    await symlink(join(directory, "none.png"), join(directory, "c.png"));

    expect((await listFiles(directory)).toSorted()).toEqual(["a.png", "b.png"]);
  });

  it("plans no deletion for a push from a missing directory", async () => {
    const calls: string[] = [];
    const root = project({});

    await expect(
      syncMedia(
        "push",
        library(calls, async () => new Blob().stream()),
        join(root, "missing"),
        {
          overwrite: false,
          delete: true,
          dryRun: false,
        },
      ),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("never replaces a file created after planning on a pull", async () => {
    const root = project({});
    const directory = join(root, "media");
    const created = async () => {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "a.png"), "local");

      return new Blob(["new"]).stream();
    };
    const { failures } = await syncMedia("pull", library([], created), directory, {
      overwrite: false,
      delete: false,
      dryRun: false,
    });

    expect(failures).toEqual([expect.stringContaining("created locally after planning")]);
    expect(await readFile(join(directory, "a.png"), "utf8")).toBe("local");
  });
});

// Dev never reaches the bucket, so a markdown reference to it renders from the dev directory.
it("points a markdown reference into the dev directory", () => {
  const rewrite = devMediaRewrite(s3Media(".astronaut-cms/s3"), "/site", "/");
  const file = "/site/src/content/blog/post.md";

  expect(rewrite("image", "https://cdn.example.com/a%20b.png", file)).toBe(
    "./../../../.astronaut-cms/s3/a b.png",
  );
  expect(rewrite("link", "https://cdn.example.com/doc.pdf", file)).toBe(
    "/.astronaut-cms/s3/doc.pdf",
  );
  expect(rewrite("image", "https://elsewhere.example/a.png", file)).toBeNull();
});

// A definition holds one URL, while an image and a link to it need different forms.
it("rewrites reference-style media through the first definition of its label", () => {
  const file = "/site/src/content/blog/post.md";
  const options: { remarkPlugins?: (() => (tree: Root, file: { path: string }) => void)[] } = {};
  const tree: Root = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "imageReference", identifier: "x", referenceType: "full", alt: "a" },
          { type: "linkReference", identifier: "x", referenceType: "full", children: [] },
          { type: "linkReference", identifier: "y", referenceType: "full", children: [] },
        ],
      },
      { type: "definition", identifier: "x", url: "https://cdn.example.com/a.png" },
      { type: "definition", identifier: "x", url: "https://elsewhere.example/b.png" },
      { type: "definition", identifier: "y", url: "https://elsewhere.example/c.png" },
    ],
  };

  addDevMediaPlugin(
    { name: "unified", options },
    devMediaRewrite(s3Media(".astronaut-cms/s3"), "/site", "/"),
  );
  options.remarkPlugins?.[0]?.()(tree, { path: file });

  expect(tree.children[0]).toMatchObject({
    children: [
      { type: "image", url: "./../../../.astronaut-cms/s3/a.png" },
      { type: "link", url: "/.astronaut-cms/s3/a.png" },
      { type: "linkReference", identifier: "y" },
    ],
  });
});
