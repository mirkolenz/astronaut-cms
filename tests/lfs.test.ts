import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatPointer, githubLfs, LfsClient, lfsMatcher, parsePointer } from "@/server/lfs";
import { fetchLfsObjects } from "@/integration/lfs-objects";
import { cmsConfigSchema } from "@/integration/config-schema";
import { lfsObject } from "@tests/fixtures/lfs";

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
  const client = new LfsClient(githubLfs("acme", "site", "ghu_token"));

  it("uploads with the declared length and verifies, sending its credential only to the LFS server", async () => {
    const calls = stubFetch({
      [BATCH]: () =>
        batchAnswer({
          upload: { href: "https://storage.example/put" },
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
    expect(calls[1]?.body).toBe("hello lfs");
    expect(calls[2]?.headers.get("authorization")).toBe(
      `Basic ${btoa("x-access-token:ghu_token")}`,
    );
  });
});

describe("fetchLfsObjects", () => {
  it("replaces every tracked pointer with its object", async () => {
    const root = await mkdtemp(join(tmpdir(), "astronaut-cms-lfs-"));

    try {
      await mkdir(join(root, "src/assets"), { recursive: true });
      await writeFile(join(root, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n");
      await writeFile(join(root, "src/assets/a.png"), formatPointer(object));
      await writeFile(join(root, "src/assets/b.png"), formatPointer(object));
      await writeFile(join(root, "src/assets/c.txt"), formatPointer(object));

      stubFetch({
        [BATCH]: () => batchAnswer({ download: { href: "https://storage.example/get" } }),
        "https://storage.example/get": () => new Response(bytes),
      });

      await expect(
        fetchLfsObjects(
          root,
          join(root, "dist"),
          cmsConfigSchema.parse({
            storage: { type: "github", repo: "acme/site", clientId: "id" },
          }),
          undefined,
        ),
      ).resolves.toEqual({ fetched: 2, skipped: 0 });
      await expect(readFile(join(root, "src/assets/a.png"), "utf8")).resolves.toBe("hello lfs");
      await expect(readFile(join(root, "src/assets/b.png"), "utf8")).resolves.toBe("hello lfs");
      // Untracked, so a pointer-shaped text file is left as it is.
      await expect(readFile(join(root, "src/assets/c.txt"), "utf8")).resolves.toBe(
        formatPointer(object),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a download that is not the object its pointer names", async () => {
    const root = await mkdtemp(join(tmpdir(), "astronaut-cms-lfs-"));

    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, ".gitattributes"), "*.png filter=lfs\n");
      await writeFile(join(root, "src/a.png"), formatPointer(object));

      stubFetch({
        [BATCH]: () => batchAnswer({ download: { href: "https://storage.example/get" } }),
        "https://storage.example/get": () => new Response("tampered!"),
      });

      await expect(
        fetchLfsObjects(
          root,
          join(root, "dist"),
          cmsConfigSchema.parse({ storage: { type: "github", repo: "acme/site", clientId: "id" } }),
          undefined,
        ),
      ).rejects.toThrow(/does not match its pointer/);
      await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe(formatPointer(object));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("honors the fetch filter and skipped download errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "astronaut-cms-lfs-"));

    try {
      await mkdir(join(root, "src/masters"), { recursive: true });
      await mkdir(join(root, "public"), { recursive: true });
      await writeFile(join(root, ".gitattributes"), "*.png filter=lfs\n");
      await writeFile(join(root, "src/a.png"), formatPointer(object));
      await writeFile(join(root, "src/masters/b.png"), formatPointer(object));
      await writeFile(join(root, "public/c.png"), formatPointer(object));

      stubFetch({
        [BATCH]: () =>
          Response.json({ objects: [{ ...object, error: { code: 404, message: "missing" } }] }),
      });

      await expect(
        fetchLfsObjects(
          root,
          join(root, "dist"),
          cmsConfigSchema.parse({
            storage: { type: "github", repo: "acme/site", clientId: "id" },
            lfs: { include: ["src/"], exclude: ["masters"], skipDownloadErrors: true },
          }),
          undefined,
        ),
      ).resolves.toEqual({ fetched: 0, skipped: 1 });
      await expect(readFile(join(root, "src/a.png"), "utf8")).resolves.toBe(formatPointer(object));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
