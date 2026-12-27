import { z } from "astro/zod";
import { describe, expect, it } from "vitest";
import { ContentValidationError } from "@/shared/diagnostics";
import {
  StaleWriteError,
  failedPrecondition,
  satisfies,
  versioned,
  type VersionedContent,
} from "@/server/storage/types";
import type { CommitOptions, FileWrite } from "@/server/storage/base";
import { occupied } from "@/server/library-path";
import { authorsCollection, blogCollection, globCollection } from "@tests/fixtures/collections";
import { StubStorage, storageOptions } from "@tests/fixtures/storage";
import type { CollectionManifest } from "@/shared/types";

// A save carries the version the edit was made against, so a write cannot
// silently discard one that landed while the editor was open. StorageBase is
// what threads it from the read to the backend's precondition; these pin that
// threading, whichever backend ends up enforcing it.

/** A backend whose whole repository is a map, versioned by write count. */
class MemoryStorage extends StubStorage {
  private readonly files = new Map<string, VersionedContent>();
  private writes = 0;

  seed(path: string, content: string): string {
    const version = `v${++this.writes}`;

    this.files.set(path, { content, version });

    return version;
  }

  protected override fetchFileContent(path: string): Promise<VersionedContent> {
    const file = this.files.get(path);

    return file
      ? Promise.resolve(file)
      : Promise.reject(Object.assign(new Error(`No such file: ${path}`), { code: "ENOENT" }));
  }

  protected override commitFile(
    path: string,
    content: string,
    _message: string,
    { precondition }: CommitOptions = {},
  ): Promise<string> {
    if (precondition && !satisfies(this.files.get(path)?.version, precondition)) {
      return Promise.reject(failedPrecondition(path, precondition));
    }

    return Promise.resolve(this.seed(path, content));
  }

  protected override removeFile(
    path: string,
    _message: string,
    expectedVersion?: string,
  ): Promise<void> {
    if (expectedVersion !== undefined && this.files.get(path)?.version !== expectedVersion) {
      return Promise.reject(new StaleWriteError(path));
    }

    this.files.delete(path);

    return Promise.resolve();
  }

  protected override commitFiles(writes: readonly FileWrite[]): Promise<void> {
    for (const { path, from, version } of writes) {
      const file = this.files.get(from ?? path);

      if (from !== undefined && this.files.has(path)) return Promise.reject(occupied(path));

      if (!file || (version !== undefined && file.version !== version)) {
        return Promise.reject(new StaleWriteError(from ?? path));
      }
    }

    for (const { path, content, from } of writes) {
      const file = this.files.get(from ?? path);

      if (from !== undefined) this.files.delete(from);

      if (typeof content === "string") this.seed(path, content);
      else if (file) this.files.set(path, file);
    }

    return Promise.resolve();
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  content(path: string): string | undefined {
    return this.files.get(path)?.content;
  }

  protected override globPaths() {
    return Promise.resolve(this.files.keys().map((path) => ({ path })));
  }
}

class FileStorage extends StubStorage {
  protected override fetchFileContent(): Promise<VersionedContent> {
    return Promise.resolve({ content: "{" });
  }
}

/** A file collection's container held in memory, versioned by write count. */
class ContainerStorage extends StubStorage {
  file: VersionedContent = {
    content: JSON.stringify({
      first: { name: "First" },
      old: { name: "Old" },
      last: { name: "Last" },
    }),
    version: "v1",
  };
  private writes = 1;

  protected override fetchFileContent(): Promise<VersionedContent> {
    return Promise.resolve(this.file);
  }

  protected override commitFile(
    path: string,
    content: string,
    _message: string,
    { precondition }: CommitOptions = {},
  ): Promise<string> {
    if (precondition && !satisfies(this.file.version, precondition)) {
      return Promise.reject(failedPrecondition(path, precondition));
    }

    this.file = { content, version: `v${++this.writes}` };

    return Promise.resolve(this.file.version!);
  }

  protected override async commitFiles(writes: readonly FileWrite[]): Promise<void> {
    for (const { path, content, version } of writes) {
      if (typeof content === "string")
        await this.commitFile(path, content, "", { precondition: versioned(version) });
    }
  }
}

const collections: CollectionManifest = { posts: blogCollection };
const fileCollections: CollectionManifest = { authors: authorsCollection };

const tomlCollections: CollectionManifest = {
  events: globCollection("**/*.toml", "src/data/events", {
    name: "events",
    type: "data",
    schema: { type: "object", shape: { published: { type: "date" } } },
  }),
};

const untypedTomlCollections: CollectionManifest = {
  events: { ...tomlCollections.events!, schema: null },
};

const unionTomlCollections: CollectionManifest = {
  events: {
    ...tomlCollections.events!,
    schema: {
      type: "object",
      shape: {
        event: {
          type: "union",
          discriminator: "kind",
          variants: [
            {
              type: "object",
              shape: { kind: { type: "literal", value: "scheduled" }, at: { type: "date" } },
            },
            {
              type: "object",
              shape: { kind: { type: "literal", value: "draft" }, note: { type: "string" } },
            },
          ],
        },
      },
    },
  },
};

const tomlFileCollections: CollectionManifest = {
  events: {
    ...tomlCollections.events!,
    loaderType: "file",
    loaderPattern: null,
    loaderBase: null,
    loaderFileName: "src/data/events.toml",
    schema: null,
  },
};

const PATH = "src/content/blog/hello.md";

function storage() {
  const store = new MemoryStorage(storageOptions(collections));

  store.seed(PATH, "---\ntitle: Hello\n---\n\nBody\n");

  return store;
}

const entry = (version?: string) => ({
  data: { title: "Hello" },
  body: "Edited",
  format: "md" as const,
  ...(version && { expectedVersion: version }),
});

describe("entry versions", () => {
  it("keeps relative images valid when copying and moving to another folder", async () => {
    const store = storage();

    store.seed(
      PATH,
      "---\ntitle: Hello # greeting\nsize: 1.10\n---\n\n![Photo](../../assets/hero.png)\n",
    );
    store.useMediaLibraries(() => ({
      existingMedia: async (paths) => new Set(paths.filter((path) => path === "hero.png")),
    }));

    await store.duplicateEntry("posts", "hello", "de/copy");

    // All else is the text of the source.
    expect(store.content("src/content/blog/de/copy.md")).toBe(
      "---\ntitle: Hello # greeting\nsize: 1.10\n---\n\n![Photo](../../../assets/hero.png)\n",
    );

    await store.renameEntry("posts", "hello", "de/hello");

    for (const id of ["de/copy", "de/hello"]) {
      expect((await store.getEntry("posts", id)).body).toContain("../../../assets/hero.png");
    }
  });

  it("hands out the version of the file the entry lives in", async () => {
    const read = await storage().getEntry("posts", "hello");

    expect(read.version).toBe("v1");
  });

  it("refuses a save based on a version the file has moved past", async () => {
    const store = storage();

    store.seed(PATH, "someone else wrote this");

    await expect(store.saveEntry("posts", "hello", entry("v1"))).rejects.toBeInstanceOf(
      StaleWriteError,
    );
  });

  // Another format is another file, which would leave the stored one beside it.
  it("refuses a save that changes the stored format", async () => {
    await expect(
      storage().saveEntry("posts", "hello", { ...entry("v1"), format: "mdx" }),
    ).rejects.toThrow(/stored as md/);
  });

  it("reports a missing entry as not found", async () => {
    await expect(storage().getEntry("posts", "missing")).rejects.toMatchObject({
      code: "notFound",
    });
  });

  it("renames a glob entry by moving its file against the version read", async () => {
    const store = storage();

    await expect(store.renameEntry("posts", "hello", "goodbye", "v0")).rejects.toBeInstanceOf(
      StaleWriteError,
    );
    expect(store.has(PATH)).toBe(true);

    await store.renameEntry("posts", "hello", "goodbye", "v1");

    expect(store.has(PATH)).toBe(false);
    expect(store.has("src/content/blog/goodbye.md")).toBe(true);
  });

  it("answers a save with the version to carry into the next one", async () => {
    const store = storage();
    const saved = await store.saveEntry("posts", "hello", entry("v1"));

    expect(saved).toBe("v2");
    await expect(store.saveEntry("posts", "hello", entry(saved))).resolves.toBe("v3");
  });

  // A deletion is derived from a read exactly as a save is, so it is guarded the
  // same way rather than taking the last word because it happens to be a delete.
  it("refuses a delete based on a version the file has moved past", async () => {
    const store = storage();

    store.seed(PATH, "someone else wrote this");

    await expect(store.deleteEntry("posts", "hello", "v1")).rejects.toBeInstanceOf(StaleWriteError);
    expect(store.has(PATH)).toBe(true);

    await expect(store.deleteEntry("posts", "hello", "v2")).resolves.toBeUndefined();
    expect(store.has(PATH)).toBe(false);
  });

  // Nothing to compare against is not the same as a conflict: a new entry, and
  // any caller that did not read first, still writes.
  it("takes the last word when no version is offered", async () => {
    const store = storage();

    store.seed(PATH, "someone else wrote this");

    await expect(store.saveEntry("posts", "hello", entry())).resolves.toBe("v3");
  });

  it("atomically refuses to create an entry at an occupied path", async () => {
    const store = storage();

    await expect(
      store.saveEntry("posts", "hello", { ...entry(), createOnly: true }),
    ).rejects.toMatchObject({ code: "occupied" });
    await expect(store.getEntry("posts", "hello")).resolves.toMatchObject({
      body: "Body",
    });
  });

  // A write carries one precondition, so a create that also names a version is
  // a claim on that version rather than on the path being free. The two used to
  // be separate flags and each backend decided for itself which of them won.
  it("prefers an offered version over absence when a create carries both", async () => {
    const store = storage();

    await expect(
      store.saveEntry("posts", "hello", { ...entry(), createOnly: true, expectedVersion: "v1" }),
    ).resolves.toBe("v2");
  });
});

/** Entry data as it comes back from the JSON API. */
const overJson = (data: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(data));

it("restores a new date declared by the collection schema", async () => {
  const store = new MemoryStorage({
    ...storageOptions(tomlCollections),
    loadCollections: async () => ({
      collections: { events: { schema: z.object({ published: z.date() }) } },
    }),
  });
  const path = "src/data/events/launch.toml";

  await store.saveEntry("events", "launch", {
    data: { published: "2026-02-03" },
    body: "",
    format: "toml",
    createOnly: true,
  });

  expect(store.content(path)).toContain("published = 2026-02-03\n");

  await store.saveEntry("events", "launch", {
    data: { published: "2026-01-03T04:05:06-0530" },
    body: "",
    format: "toml",
  });

  expect(store.content(path)).toContain("published = 2026-01-03T04:05:06.000-05:30\n");

  await expect(
    store.saveEntry("events", "launch", {
      data: { published: "not-a-date" },
      body: "",
      format: "toml",
    }),
  ).rejects.toBeInstanceOf(ContentValidationError);
});

it("restores a new date inside a discriminated union", async () => {
  const store = new MemoryStorage(storageOptions(unionTomlCollections));
  const path = "src/data/events/launch.toml";

  await store.saveEntry("events", "launch", {
    data: { event: { kind: "scheduled", at: "2026-02-03" } },
    body: "",
    format: "toml",
    createOnly: true,
  });

  expect(store.content(path)).toContain("at = 2026-02-03\n");
});

it("keeps untyped TOML dates and quoted date-looking text distinct", async () => {
  const store = new MemoryStorage(storageOptions(untypedTomlCollections));
  const path = "src/data/events/launch.toml";

  store.seed(
    path,
    'published = 2026-01-01\nupdated = 2026-01-01T10:00:00+02:00\nnote = "2026-01-01"\n',
  );

  const read = await store.getEntry("events", "launch");
  const data = overJson(read.data);

  await store.saveEntry("events", "launch", { data, body: "", format: "toml" });

  expect(store.content(path)).toBe(
    'published = 2026-01-01\nupdated = 2026-01-01T10:00:00+02:00\nnote = "2026-01-01"\n',
  );

  await store.saveEntry("events", "launch", {
    data: { ...data, published: "not-a-date" },
    body: "",
    format: "toml",
  });

  expect(store.content(path)).toContain('published = "not-a-date"\n');
});

it("keeps a date in another spelling when another field changes", async () => {
  const posts = globCollection("**/*.md", "src/content/blog", {
    schema: { type: "object", shape: { title: { type: "string" }, date: { type: "date" } } },
  });
  const store = new MemoryStorage(storageOptions({ posts }));
  const path = "src/content/blog/a.md";
  const source = "---\ntitle: A\ndate: Jul 08 2022\n---\n\nBody\n";

  store.seed(path, source);

  const { data } = await store.getEntry("posts", "a");

  await store.saveEntry("posts", "a", {
    data: { ...overJson(data), title: "B" },
    body: "Body",
    format: "md",
  });

  expect(store.content(path)).toBe(source.replace("title: A", "title: B"));
});

it("restores dates in an untyped TOML file collection", async () => {
  const store = new ContainerStorage(storageOptions(tomlFileCollections));

  store.file = { content: "[launch]\npublished = 2026-01-01\n", version: "v1" };

  const read = await store.getEntry("events", "launch");
  const data = overJson(read.data);

  await store.saveEntry("events", "launch", { data, body: "", format: "toml" });

  expect(store.file.content).toContain("published = 2026-01-01\n");
});

it("refuses a TOML order that puts a number-like id after another", async () => {
  const events = { ...tomlFileCollections.events!, sort: { by: "file" as const } };
  const store = new ContainerStorage(storageOptions({ events }));
  const content = '[1]\ntitle = "a"\n\n[launch]\ntitle = "b"\n';

  store.file = { content, version: "v1" };

  await expect(store.reorderEntries("events", ["launch", "1"])).rejects.toThrow("TOML lists");
  expect(store.file.content).toBe(content);
});

describe("file collections", () => {
  it("surfaces malformed container content instead of presenting an empty collection", async () => {
    const store = new FileStorage(storageOptions(fileCollections));

    await expect(store.listEntries("authors")).rejects.toThrow();
  });

  it("titles listed entries by the collection's title field", async () => {
    const store = new ContainerStorage(
      storageOptions({ authors: { ...authorsCollection, titleField: "name" } }),
    );

    expect((await store.listEntries("authors")).map(({ title }) => title)).toEqual([
      "First",
      "Old",
      "Last",
    ]);
  });

  it("refuses to delete an entry the container does not hold", async () => {
    const store = new ContainerStorage(storageOptions(fileCollections));

    await expect(store.deleteEntry("authors", "missing")).rejects.toMatchObject({
      code: "notFound",
    });
    expect(Object.keys(JSON.parse(store.file.content))).toEqual(["first", "old", "last"]);
  });

  // An entry's position can be the collection's order, so a rename rewrites the
  // container once, in place, against the version the editor read.
  it("renames an entry in place, refusing a stale container", async () => {
    const store = new ContainerStorage(storageOptions(fileCollections));

    await expect(store.renameEntry("authors", "old", "new", "v0")).rejects.toBeInstanceOf(
      StaleWriteError,
    );

    await store.renameEntry("authors", "old", "new", "v1");

    expect(Object.keys(JSON.parse(store.file.content))).toEqual(["first", "new", "last"]);
  });
});

const BIB = "src/assets/publications.bib";

const sourceCollections: CollectionManifest = {
  ...collections,
  publications: {
    name: "publications",
    type: "content",
    loaderType: "source",
    loaderPattern: null,
    loaderBase: null,
    loaderFileName: BIB,
    sort: { by: "id" },
    i18n: null,
    fixedEntries: null,
    schema: null,
  },
};

// The file of a source collection is the site's parser's to read, so the CMS
// writes it whole, guarded by its version as an entry's file is.
describe("source collections", () => {
  it("reads a missing file as empty and writes the file against the version read", async () => {
    const store = new MemoryStorage(storageOptions(sourceCollections));

    await expect(store.getSource("publications")).resolves.toEqual({ path: BIB, content: "" });

    const version = await store.saveSource("publications", "@article{a}");

    await expect(store.getSource("publications")).resolves.toEqual({
      path: BIB,
      content: "@article{a}",
      version,
    });

    store.seed(BIB, "someone else wrote this");

    await expect(store.saveSource("publications", "@article{b}", version)).rejects.toBeInstanceOf(
      StaleWriteError,
    );
    await expect(store.getSource("posts")).rejects.toBeInstanceOf(ContentValidationError);
  });

  it("lists no entries of its own and leaves the other collections' as they are", async () => {
    const store = new MemoryStorage(storageOptions(sourceCollections));

    store.seed(PATH, "---\ntitle: Hello\n---\n");
    store.seed(BIB, "@article{a, title = {A}}");

    await expect(store.listEntries("publications")).resolves.toEqual([]);
    await expect(store.getFileLayout("publications")).rejects.toThrow("not a file collection");
    await expect(store.listEntries("posts")).resolves.toEqual([
      expect.objectContaining({ id: "hello", path: PATH }),
    ]);
    await expect(
      store.saveEntry("publications", "a", { data: {}, body: "", format: "json" }),
    ).rejects.toBeInstanceOf(ContentValidationError);
  });
});
