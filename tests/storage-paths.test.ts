import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "pathe";
import { describe, expect, it } from "vitest";
import { LocalStorage } from "@/server/storage/local";
import type { FileWrite } from "@/server/storage/base";
import type { MediaUpload } from "@/server/storage/types";
import { lfsObject } from "@tests/fixtures/lfs";
import type { CollectionManifest } from "@/shared/types";
import { authorsCollection, blogCollection } from "@tests/fixtures/collections";
import { project } from "@tests/fixtures/project";
import { storageOptions } from "@tests/fixtures/storage";
import { devBranch } from "@tests/fixtures/dev-branch";

class TestLocalStorage extends LocalStorage {
  move(from: string, to: string, edits: FileWrite[] = []) {
    return this.commitFiles([...edits, { path: to, from }], "Move");
  }

  source(path: string) {
    return this.fetchFileContent(path);
  }
}

const MEDIA_DIRECTORY = "src/assets";

// The fixture's library is rooted at MEDIA_DIRECTORY already.
const localOptions = storageOptions({});

/** The backend of a dev server on `rootDir`. */
async function open(rootDir: string, options = localOptions): Promise<TestLocalStorage> {
  return new TestLocalStorage(await devBranch(rootDir, options), options);
}

/** A text as the upload route hands it on, a stream with its declared size. */
function upload(text: string): MediaUpload {
  const bytes = new TextEncoder().encode(text);

  return { body: new Blob([bytes]).stream(), size: bytes.byteLength, sha256: lfsObject(bytes).oid };
}

describe("LocalStorage paths", () => {
  it("does not report an escaped managed directory as an empty listing", async () => {
    const parent = project({});
    const rootDir = join(parent, "project");

    await mkdir(join(rootDir, "src"), { recursive: true });
    await mkdir(join(parent, "outside"));
    await symlink(join(parent, "outside"), join(rootDir, MEDIA_DIRECTORY));

    const storage = await open(rootDir);

    await expect(storage.listMedia()).rejects.toThrow(/managed directory/);
  });

  it("refuses a file that is not UTF-8 and skips a dangling link in a listing", async () => {
    const parent = project({});
    const directory = join(parent, MEDIA_DIRECTORY);

    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "a.png"), "a");
    await symlink(join(parent, "missing"), join(directory, "dangling.png"));
    await writeFile(join(directory, "binary.png"), new Uint8Array([0xff, 0xfe]));

    const storage = await open(parent);

    await expect(storage.listMedia()).resolves.toMatchObject([
      { path: "a.png" },
      { path: "binary.png" },
    ]);
    await expect(storage.source(`${MEDIA_DIRECTORY}/binary.png`)).rejects.toThrow(/not UTF-8/);
  });

  it("does not replace an existing file on upload", async () => {
    const parent = project({});
    const target = join(parent, MEDIA_DIRECTORY, "target.png");

    await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
    await writeFile(target, "existing");

    const storage = await open(parent);

    await expect(storage.uploadMedia("target.png", upload("new"), false)).rejects.toThrow(
      /already exists/,
    );
    await expect(readFile(target, "utf8")).resolves.toBe("existing");
  });

  // Written beside the target first, so a failed upload replaces nothing and leaves nothing.
  it("keeps the replaced file whole when its upload fails", async () => {
    const parent = project({});
    const directory = join(parent, MEDIA_DIRECTORY);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("aborted"));
      },
    });

    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "target.png"), "existing");

    const storage = await open(parent);

    const failing = { body, size: 7, sha256: "0".repeat(64) };

    await expect(storage.uploadMedia("target.png", failing, true)).rejects.toThrow("aborted");
    await expect(readFile(join(directory, "target.png"), "utf8")).resolves.toBe("existing");
    await expect(readdir(directory)).resolves.toEqual(["target.png"]);
  });

  // On a case-insensitive filesystem the new name is the source itself.
  it("renames a file whose name only changes case", async () => {
    const parent = project({});
    const directory = join(parent, MEDIA_DIRECTORY);

    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "photo.png"), "photo");

    const storage = await open(parent);

    await storage.move(`${MEDIA_DIRECTORY}/photo.png`, `${MEDIA_DIRECTORY}/Photo.png`);

    await expect(readdir(directory)).resolves.toEqual(["Photo.png"]);
    await expect(readFile(join(directory, "Photo.png"), "utf8")).resolves.toBe("photo");
  });

  it("refuses hidden and disallowed repository media paths", async () => {
    const parent = project({});
    const source = join(parent, MEDIA_DIRECTORY, "source.png");
    const hidden = join(parent, MEDIA_DIRECTORY, ".hidden.png");

    await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
    await writeFile(source, "source");
    await writeFile(hidden, "hidden");

    const storage = await open(parent);

    await expect(storage.readMedia(".hidden.png")).rejects.toThrow(/hidden/);
    await expect(storage.renameMedia("source.png", "target.jpg")).rejects.toThrow(
      /allowed media type/,
    );
    await expect(readFile(source, "utf8")).resolves.toBe("source");
  });

  it("refuses a symlink that leaves a managed directory", async () => {
    const parent = project({});
    const rootDir = join(parent, "project");

    await mkdir(join(rootDir, MEDIA_DIRECTORY), { recursive: true });
    await writeFile(join(parent, "secret"), "private");
    await symlink(join(parent, "secret"), join(rootDir, MEDIA_DIRECTORY, "secret.png"));

    const storage = await open(rootDir);

    await expect(storage.readMedia("secret.png")).rejects.toThrow(/managed directory/);
    await expect(storage.uploadMedia("secret.png", upload("overwrite"), true)).rejects.toThrow(
      /managed directory/,
    );
    await expect(readFile(join(parent, "secret"), "utf8")).resolves.toBe("private");
  });

  // Checked before anything is written, so the edits of a refused move are not left behind.
  it("does not overwrite the destination of a media move, nor write its edits", async () => {
    const parent = project({});
    const source = join(parent, MEDIA_DIRECTORY, "source.png");
    const target = join(parent, MEDIA_DIRECTORY, "target.png");
    const edited = join(parent, MEDIA_DIRECTORY, "edited.png");

    await mkdir(join(parent, MEDIA_DIRECTORY), { recursive: true });
    await writeFile(source, "source");
    await writeFile(target, "target");
    await writeFile(edited, "before");

    const storage = await open(parent);

    await expect(
      storage.move(`${MEDIA_DIRECTORY}/source.png`, `${MEDIA_DIRECTORY}/target.png`, [
        { path: `${MEDIA_DIRECTORY}/edited.png`, content: "after" },
      ]),
    ).rejects.toMatchObject({ code: "occupied" });
    await expect(readFile(source, "utf8")).resolves.toBe("source");
    await expect(readFile(target, "utf8")).resolves.toBe("target");
    await expect(readFile(edited, "utf8")).resolves.toBe("before");
  });

  // A glob entry moves with its referrers rewritten, a file collection's container among them.
  it("renames an entry with the edits of its referrers", async () => {
    const parent = project({});
    const collections: CollectionManifest = {
      posts: { ...blogCollection, schema: null },
      authors: { ...authorsCollection, schema: null },
    };
    const blog = join(parent, "src/content/blog");
    const authors = join(parent, "src/data/authors.json");

    await mkdir(blog, { recursive: true });
    await mkdir(join(parent, "src/data"));
    await writeFile(join(blog, "hello.md"), "---\ntitle: Hello\n---\n");
    await writeFile(join(blog, "other.md"), "---\nrelated: hello\n---\n");
    await writeFile(authors, JSON.stringify({ ann: { post: "hello" } }));

    const storage = await open(parent, storageOptions(collections));
    const other = await storage.getEntry("posts", "other");
    const ann = await storage.getEntry("authors", "ann");
    const { version = "" } = await storage.getEntry("posts", "hello");

    await storage.renameEntry("posts", "hello", "goodbye", version, [
      { ...other, collection: "posts", data: { related: "goodbye" } },
      { ...ann, collection: "authors", data: { post: "goodbye" } },
    ]);

    await expect(readdir(blog)).resolves.toEqual(["goodbye.md", "other.md"]);
    await expect(readFile(join(blog, "other.md"), "utf8")).resolves.toContain("related: goodbye");
    await expect(readFile(authors, "utf8")).resolves.toContain('"post": "goodbye"');
  });
});
