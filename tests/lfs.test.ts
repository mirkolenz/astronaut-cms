import { readFile, writeFile } from "node:fs/promises";
import { join } from "pathe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatPointer, LfsClient, lfsMatcher, lfsRemote, parsePointer } from "@/server/lfs";
import { fetchLfsObjects } from "@/integration/lfs-objects";
import { cmsConfigSchema } from "@/integration/config-schema";
import { lfsObject } from "@tests/fixtures/lfs";
import { project } from "@tests/fixtures/project";

const bytes = new TextEncoder().encode("hello lfs");
const object = lfsObject(bytes);
const BATCH = "https://github.com/acme/site.git/info/lfs/objects/batch";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

/** Answers each request by URL, recording what was sent, a streamed body read whole. */
function stubFetch(routes: Record<string, () => Response>): Call[] {
  const calls: Call[] = [];

  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const body =
      init.body instanceof ReadableStream ? await new Response(init.body).text() : init.body;

    calls.push({
      url: input,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body,
    });

    const route = routes[input];

    if (!route) throw new Error(`Unexpected request to ${input}`);

    return route();
  });

  return calls;
}

const batchAnswer = (actions: Record<string, { href: string; header?: Record<string, string> }>) =>
  Response.json({ objects: [{ oid: object.oid, size: object.size, actions }] });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pointers", () => {
  it("reads back what it writes, and nothing else", () => {
    expect(parsePointer(formatPointer(object))).toEqual(object);
    expect(
      parsePointer("version https://git-lfs.github.com/spec/v1\noid md5:abc\nsize 1\n"),
    ).toBeNull();
    expect(parsePointer("hello lfs")).toBeNull();
  });
});

describe("lfsMatcher", () => {
  it("matches as git does: names at any depth, anchored paths, and the last filter line", () => {
    const matcher = lfsMatcher(
      [
        "# media",
        "*.png filter=lfs diff=lfs merge=lfs -text",
        "/docs/*.pdf filter=lfs",
        "src/assets/icons/*.png -filter",
        "*.md text",
        "build/ filter=lfs",
      ].join("\n"),
    );
    const tracked = (path: string) => matcher?.(path);

    expect(tracked("src/assets/a.png")).toBe(true);
    expect(tracked("docs/guide.pdf")).toBe(true);
    expect(tracked("site/docs/guide.pdf")).toBe(false);
    expect(tracked("src/assets/icons/x.png")).toBe(false);
    expect(tracked("README.md")).toBe(false);
    expect(tracked("build/out.bin")).toBe(false);
  });

  // Git's wildmatch has no braces, so the pattern names a file called exactly that.
  it("reads no brace expansion into a pattern", () => {
    expect(lfsMatcher("*.{png,jpg} filter=lfs\n")?.("a.png")).toBe(false);
  });

  // How `git lfs track` writes a name with a space.
  it("reads a POSIX character class", () => {
    expect(lfsMatcher("my[[:space:]]file.psd filter=lfs\n")?.("art/my file.psd")).toBe(true);
  });

  it("reads quoted paths and refuses macros that change the filter", () => {
    const match = lfsMatcher('"art/my ä.png" filter=lfs\n"other\\377" text');

    expect(match?.("art/my ä.png")).toBe(true);
    expect(() => lfsMatcher(String.raw`"art/my \303\244.png" filter=lfs`)).toThrow(/Escapes/);
    expect(() => lfsMatcher("[attr]asset filter=lfs\n*.psd asset")).toThrow(/macro.*filter/);
    expect(() => lfsMatcher("[attr]small -filter")).toThrow(/macro.*filter/);
    expect(lfsMatcher("[attr]binary -text")).toBeNull();
  });

  it("has nothing to match where no line routes a path through LFS", () => {
    expect(lfsMatcher("* text=auto\n*.png binary\n")).toBeNull();
  });
});

describe("LfsClient", () => {
  const client = new LfsClient(
    lfsRemote({ type: "github", owner: "acme", repo: "site" }, "ghu_token"),
  );

  it("uploads with the declared length and verifies, sending its credential only to the LFS server", async () => {
    const calls = stubFetch({
      [BATCH]: () =>
        batchAnswer({
          // GitLab asks for a chunked upload, which is the fetch's to decide.
          upload: {
            href: "https://storage.example/put",
            header: { "Transfer-Encoding": "chunked", "x-amz-acl": "private" },
          },
          verify: { href: "https://github.com/acme/site.git/info/lfs/verify" },
        }),
      "https://storage.example/put": () => new Response(null, { status: 200 }),
      "https://github.com/acme/site.git/info/lfs/verify": () => new Response(null, { status: 200 }),
    });

    await client.upload(object, new Blob([bytes]).stream());

    expect(calls.map((call) => call.method)).toEqual(["POST", "PUT", "POST"]);
    expect(calls[0]?.headers.get("authorization")).toBe(
      `Basic ${btoa("x-access-token:ghu_token")}`,
    );
    expect(calls[1]?.headers.get("content-length")).toBe(String(object.size));
    expect(calls[1]?.headers.has("authorization")).toBe(false);
    expect(calls[1]?.headers.has("transfer-encoding")).toBe(false);
    expect(calls[1]?.headers.get("x-amz-acl")).toBe("private");
    expect(calls[1]?.body).toBe("hello lfs");
    expect(calls[2]?.headers.get("authorization")).toBe(
      `Basic ${btoa("x-access-token:ghu_token")}`,
    );
  });
});

describe("fetchLfsObjects", () => {
  const storage = cmsConfigSchema.parse({
    storage: { type: "github", repo: "acme/site", clientId: "id" },
  }).storage;
  const fetchObjects = (root: string) =>
    fetchLfsObjects(root, join(root, "dist"), join(root, ".cache"), storage, undefined);

  it("replaces every tracked pointer with its object, downloaded once", async () => {
    const root = project({
      ".gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n",
      "src/assets/a.png": formatPointer(object),
      "src/assets/b.png": formatPointer(object),
      "src/assets/c.txt": formatPointer(object),
    });

    let limited = true;
    const calls = stubFetch({
      [BATCH]: () => batchAnswer({ download: { href: "https://storage.example/get" } }),
      "https://storage.example/get": () => {
        const wait =
          limited && new Response(null, { status: 429, headers: { "retry-after": "0" } });
        limited = false;

        return wait || new Response(bytes);
      },
    });

    await expect(fetchObjects(root)).resolves.toBe(2);
    // One batch and one object, whose download was refused once.
    expect(calls).toHaveLength(3);
    await expect(readFile(join(root, "src/assets/a.png"), "utf8")).resolves.toBe("hello lfs");
    await expect(readFile(join(root, "src/assets/b.png"), "utf8")).resolves.toBe("hello lfs");
    // Untracked, so a pointer-shaped text file is left as it is.
    await expect(readFile(join(root, "src/assets/c.txt"), "utf8")).resolves.toBe(
      formatPointer(object),
    );

    // A fresh checkout takes them from the cache.
    await writeFile(join(root, "src/assets/a.png"), formatPointer(object));
    await expect(fetchObjects(root)).resolves.toBe(1);
    await expect(readFile(join(root, "src/assets/a.png"), "utf8")).resolves.toBe("hello lfs");
    expect(calls).toHaveLength(3);
  });

  it("evicts corrupt bytes and downloads again on the next build", async () => {
    const cached = `.cache/lfs/${object.oid}`;
    const root = project({
      ".gitattributes": "*.png filter=lfs\n",
      "src/a.png": formatPointer(object),
      [cached]: "tampered!",
    });
    const calls = stubFetch({
      [BATCH]: () => batchAnswer({ download: { href: "https://storage.example/get" } }),
      "https://storage.example/get": () => new Response(bytes),
    });

    await expect(fetchObjects(root)).rejects.toThrow(/Rebuild to download/);
    expect(calls).toHaveLength(0);
    await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe(formatPointer(object));
    await expect(readFile(join(root, cached))).rejects.toMatchObject({ code: "ENOENT" });

    await expect(fetchObjects(root)).resolves.toBe(1);
    expect(calls).toHaveLength(2);
    await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe("hello lfs");
  });

  it("checks each pointer's size and keeps a valid shared cache entry", async () => {
    const first = formatPointer({ ...object, size: object.size + 1 });
    const root = project({
      ".gitattributes": "*.png filter=lfs\n",
      "src/a.png": first,
      "src/b.png": formatPointer(object),
      [`.cache/lfs/${object.oid}`]: "hello lfs",
    });
    const calls = stubFetch({});

    await expect(fetchObjects(root)).rejects.toThrow("src/a.png declares");
    expect(calls).toHaveLength(0);
    await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe(first);
    await expect(readFile(join(root, "src/b.png"), "utf8")).resolves.toBe("hello lfs");
    await expect(readFile(join(root, ".cache/lfs", object.oid), "utf8")).resolves.toBe("hello lfs");
  });

  it("refuses a download that is not the object its pointer names", async () => {
    const root = project({
      ".gitattributes": "*.png filter=lfs\n",
      "src/a.png": formatPointer(object),
    });

    stubFetch({
      [BATCH]: () => batchAnswer({ download: { href: "https://storage.example/get" } }),
      "https://storage.example/get": () => new Response("tampered!"),
    });

    await expect(fetchObjects(root)).rejects.toThrow(/does not match its pointer/);
    await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe(formatPointer(object));
  });
});
