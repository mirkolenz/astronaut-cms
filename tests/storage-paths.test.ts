import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { describe, expect, it } from "vitest";
import { LocalStorage } from "@/server/storage/local";
import type { FileWrite } from "@/server/storage/base";
import type { MediaUpload } from "@/server/storage/types";
import type { CollectionManifest } from "@/shared/types";
import { storageOptions } from "@tests/fixtures/storage";

class TestLocalStorage extends LocalStorage {
  move(from: string, to: string, edits: FileWrite[] = []) {
    return this.commitFiles([...edits, { path: to, from }]);
  }
}

const MEDIA_DIRECTORY = "src/assets";

/** A throwaway project tree, removed however the test ends. */
async function inProject(run: (parent: string) => Promise<void>): Promise<void> {
  const parent = await mkdtemp(join(tmpdir(), "astronaut-cms-storage-"));

  try {
    await run(parent);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

// The fixture's library is rooted at MEDIA_DIRECTORY already.
const localOptions = storageOptions({});

/** A text as the upload route hands it on, a stream with its declared size. */
function upload(text: string): MediaUpload {
  const bytes = new TextEncoder().encode(text);

  return { body: new Blob([bytes]).stream(), size: bytes.byteLength };
}

describe("LocalStorage paths", () => {
  it("does not report an escaped managed directory as an empty listing", async () => {
    await inProject(async (parent) => {
      const rootDir = join(parent, "project");

      await mkdir(join(rootDir, "src"), { recursive: true });
      await mkdir(join(parent, "outside"));
      await symlink(join(parent, "outside"), join(rootDir, MEDIA_DIRECTORY));

      const storage = new LocalStorage({ rootDir }, localOptions);

      await expect(storage.listMedia()).rejects.toThrow(/managed directory/);
    });
  });

  it("does not replace an existing file on upload", async () => {
    await inProject(async (parent) => {
      const target = join(parent, MEDIA_DIRECTORY, "target.png");

      await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
      await writeFile(target, "existing");

      const storage = new LocalStorage({ rootDir: parent }, localOptions);

      await expect(storage.uploadMedia("target.png", upload("new"), false)).rejects.toThrow(
        /already exists/,
      );
      await expect(readFile(target, "utf8")).resolves.toBe("existing");
    });
  });

  // Written beside the target first, so a failed upload replaces nothing and leaves nothing.
  it("keeps the replaced file whole when its upload fails", async () => {
    await inProject(async (parent) => {
      const directory = join(parent, MEDIA_DIRECTORY);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
          controller.error(new Error("aborted"));
        },
      });

      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "target.png"), "existing");

      const storage = new LocalStorage({ rootDir: parent }, localOptions);

      await expect(storage.uploadMedia("target.png", { body, size: 7 }, true)).rejects.toThrow(
        "aborted",
      );
      await expect(readFile(join(directory, "target.png"), "utf8")).resolves.toBe("existing");
      await expect(readdir(directory)).resolves.toEqual(["target.png"]);
    });
  });

  // On a case-insensitive filesystem the new name is the source itself.
  it("renames a file whose name only changes case", async () => {
    await inProject(async (parent) => {
      const directory = join(parent, MEDIA_DIRECTORY);

      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "photo.png"), "photo");

      const storage = new TestLocalStorage({ rootDir: parent }, localOptions);

      await storage.move(`${MEDIA_DIRECTORY}/photo.png`, `${MEDIA_DIRECTORY}/Photo.png`);

      await expect(readdir(directory)).resolves.toEqual(["Photo.png"]);
      await expect(readFile(join(directory, "Photo.png"), "utf8")).resolves.toBe("photo");
    });
  });

  it("refuses hidden and disallowed repository media paths", async () => {
    await inProject(async (parent) => {
      const source = join(parent, MEDIA_DIRECTORY, "source.png");
      const hidden = join(parent, MEDIA_DIRECTORY, ".hidden.png");

      await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
      await writeFile(source, "source");
      await writeFile(hidden, "hidden");

      const storage = new LocalStorage({ rootDir: parent }, localOptions);

      await expect(storage.readMedia(".hidden.png")).rejects.toThrow(/hidden/);
      await expect(storage.renameMedia("source.png", "target.jpg")).rejects.toThrow(
        /allowed media type/,
      );
      await expect(readFile(source, "utf8")).resolves.toBe("source");
    });
  });

  it("refuses a symlink that leaves a managed directory", async () => {
    await inProject(async (parent) => {
      const rootDir = join(parent, "project");

      await mkdir(join(rootDir, MEDIA_DIRECTORY), { recursive: true });
      await writeFile(join(parent, "secret"), "private");
      await symlink(join(parent, "secret"), join(rootDir, MEDIA_DIRECTORY, "secret.png"));

      const storage = new LocalStorage({ rootDir }, localOptions);

      await expect(storage.readMedia("secret.png")).rejects.toThrow(/managed directory/);
      await expect(storage.uploadMedia("secret.png", upload("overwrite"), true)).rejects.toThrow(
        /managed directory/,
      );
      await expect(readFile(join(parent, "secret"), "utf8")).resolves.toBe("private");
    });
  });

  // Checked before anything is written, so the edits of a refused move are not left behind.
  it("does not overwrite the destination of a media move, nor write its edits", async () => {
    await inProject(async (parent) => {
      const source = join(parent, MEDIA_DIRECTORY, "source.png");
      const target = join(parent, MEDIA_DIRECTORY, "target.png");
      const edited = join(parent, MEDIA_DIRECTORY, "edited.png");

      await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
      await writeFile(source, "source");
      await writeFile(target, "target");
      await writeFile(edited, "before");

      const storage = new TestLocalStorage({ rootDir: parent }, localOptions);

      await expect(
        storage.move(`${MEDIA_DIRECTORY}/source.png`, `${MEDIA_DIRECTORY}/target.png`, [
          { path: `${MEDIA_DIRECTORY}/edited.png`, content: "after" },
        ]),
      ).rejects.toMatchObject({ code: "occupied" });
      await expect(readFile(source, "utf8")).resolves.toBe("source");
      await expect(readFile(target, "utf8")).resolves.toBe("target");
      await expect(readFile(edited, "utf8")).resolves.toBe("before");
    });
  });

  // A glob entry moves with its referrers rewritten, a file collection's container among them.
  it("renames an entry with the edits of its referrers", async () => {
    await inProject(async (parent) => {
      const collections: CollectionManifest = {
        posts: {
          name: "posts",
          type: "content",
          loaderType: "glob",
          loaderPattern: "**/*.md",
          loaderBase: "src/content/blog",
          loaderFileName: null,
          sort: { by: "id" },
          i18n: null,
          singleton: null,
          schema: null,
        },
        authors: {
          name: "authors",
          type: "data",
          loaderType: "file",
          loaderPattern: null,
          loaderBase: null,
          loaderFileName: "src/data/authors.json",
          sort: { by: "file" },
          i18n: null,
          singleton: null,
          schema: null,
        },
      };
      const blog = join(parent, "src/content/blog");
      const authors = join(parent, "src/data/authors.json");

      await mkdir(blog, { recursive: true });
      await mkdir(join(parent, "src/data"));
      await writeFile(join(blog, "hello.md"), "---\ntitle: Hello\n---\n");
      await writeFile(join(blog, "other.md"), "---\nrelated: hello\n---\n");
      await writeFile(authors, JSON.stringify({ ann: { post: "hello" } }));

      const storage = new LocalStorage({ rootDir: parent }, storageOptions(collections));
      const other = await storage.getEntry("posts", "other");
      const ann = await storage.getEntry("authors", "ann");

      await storage.renameEntry("posts", "hello", "goodbye", undefined, [
        { ...other, collection: "posts", data: { related: "goodbye" } },
        { ...ann, collection: "authors", data: { post: "goodbye" } },
      ]);

      await expect(readdir(blog)).resolves.toEqual(["goodbye.md", "other.md"]);
      await expect(readFile(join(blog, "other.md"), "utf8")).resolves.toContain("related: goodbye");
      await expect(readFile(authors, "utf8")).resolves.toContain('"post": "goodbye"');
    });
  });
});
