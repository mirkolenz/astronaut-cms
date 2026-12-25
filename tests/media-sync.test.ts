import { backend } from "@tests/fixtures/context";
import { createHash } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "pathe";
import { describe, expect, it } from "vitest";
import { syncMedia } from "@/cli/media-sync";
import { hashedMediaPath } from "@/shared/media";
import { listFiles } from "@/server/storage/files";
import type { ObjectStoreLibrary } from "@/server/media";
import { project } from "@tests/fixtures/project";
import type { Root } from "mdast";
import { addDevMediaPlugin, devMediaRewrite } from "@/integration/dev-media";
import { s3Media } from "@tests/fixtures/media";

describe("syncMedia", () => {
  const library = (
    calls: string[],
    download: (path: string) => Promise<ReadableStream<Uint8Array>>,
  ) =>
    backend<ObjectStoreLibrary>({
      admits: () => true,
      listMedia: async () => [{ path: "a.png", size: 3 }],
      download,
      deleteMedia: async (path: string) => void calls.push(`delete ${path}`),
    });
  const empty = async () => new Blob().stream();
  const options = { delete: false, rename: false, dryRun: false };

  it("pushes only files named by their content, renaming the others where asked", async () => {
    const directory = project({ "hero.png": "hero" });
    const sha256 = createHash("sha256").update("hero").digest("hex");
    const named = hashedMediaPath("hero.png", sha256);
    const plan = (rename: boolean) =>
      syncMedia("push", library([], empty), directory, {
        delete: true,
        rename,
        dryRun: true,
      });

    // A refused file withholds every removal, as content may still need what would go.
    await expect(plan(false)).resolves.toEqual({
      plan: { copy: [], remove: [], renamed: [], differing: [] },
      failures: [
        expect.stringContaining(`hero.png: rename it to ${named}`),
        expect.stringContaining("removed nothing"),
      ],
    });
    await expect(plan(true)).resolves.toEqual({
      plan: { copy: [named], remove: ["a.png"], renamed: [["hero.png", named]], differing: [] },
      failures: [],
    });

    await writeFile(join(directory, "stale.0000000000000000.png"), "hero");
    await syncMedia("push", library([], empty), directory, {
      delete: false,
      rename: true,
      dryRun: true,
    });
    expect((await listFiles(directory)).toSorted()).toEqual([
      "hero.png",
      "stale.0000000000000000.png",
    ]);
  });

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
      syncMedia("push", library(calls, empty), join(root, "missing"), { ...options, delete: true }),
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
    const { failures } = await syncMedia("pull", library([], created), directory, options);

    expect(failures).toEqual([expect.stringContaining("EEXIST")]);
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
