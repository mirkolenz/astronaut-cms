import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configuredRemote,
  formatPointer,
  githubLfs,
  LfsClient,
  lfsMatcher,
  parseLfsConfig,
  parsePointer,
} from "@/server/lfs";
import { fetchLfsObjects } from "@/integration/lfs-objects";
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

  it("has nothing to match where no line routes a path through LFS", () => {
    expect(lfsMatcher("* text=auto\n*.png binary\n")).toBeNull();
  });
});

describe("parseLfsConfig", () => {
  it("reads git's config syntax, preferring lfs.url to the origin remote's", () => {
    const config = parseLfsConfig(
      [
        "# shared LFS settings",
        '[remote "origin"]',
        "\tlfsurl = https://ignored.example",
        "[LFS]",
        '  URL = "https://lfs.example/site" ; trailing comment',
        "  fetchexclude = masters/, *.psd,\\",
        "    docs/raw",
        "  skipdownloaderrors = yes",
      ].join("\n"),
    );

    expect(config).toMatchObject({ url: "https://lfs.example/site", skipDownloadErrors: true });
    expect(config.fetches("src/assets/a.png")).toBe(true);
    expect(config.fetches("masters/2024/a.png")).toBe(false);
    expect(config.fetches("src/assets/masters/a.png")).toBe(false);
    expect(config.fetches("src/a.psd")).toBe(false);
    expect(config.fetches("docs/raw/a.pdf")).toBe(false);
    expect(config.fetches("src/docs/raw/a.pdf")).toBe(true);
    expect(parseLfsConfig('[remote "origin"]\nlfsurl = https://a.example').url).toBe(
      "https://a.example",
    );
    expect(() => parseLfsConfig('[lfs]\nurl = "open')).toThrow("Bad config line 2.");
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

  it("uploads to lfs.pushurl, keeping the git host's credential from another server", async () => {
    const configured = new LfsClient(
      configuredRemote(
        githubLfs("acme", "site", "ghu_token"),
        parseLfsConfig(
          "[lfs]\nurl = https://lfs.example/site\npushurl = https://push.example/site\n",
        ),
      ),
    );
    const calls = stubFetch({
      "https://push.example/site/objects/batch": () => batchAnswer({}),
    });

    await configured.upload(object, new Blob([bytes]).stream());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.has("authorization")).toBe(false);
    expect(() => parseLfsConfig("[lfs]\nurl = git@host:site")).toThrow("not an HTTP URL");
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
        fetchLfsObjects(root, { storage: { type: "github", repo: "acme/site", clientId: "id" } }),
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

  it("honors .lfsconfig: its server, its fetch filter and skipped download errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "astronaut-cms-lfs-"));

    try {
      await mkdir(join(root, "masters"), { recursive: true });
      await writeFile(join(root, ".gitattributes"), "*.png filter=lfs\n");
      await writeFile(
        join(root, ".lfsconfig"),
        "[lfs]\n\turl = https://lfs.example/site\n\tfetchexclude = masters\n\tskipdownloaderrors = true\n",
      );
      await writeFile(join(root, "a.png"), formatPointer(object));
      await writeFile(join(root, "masters/b.png"), formatPointer(object));

      stubFetch({
        "https://lfs.example/site/objects/batch": () =>
          Response.json({ objects: [{ ...object, error: { code: 404, message: "missing" } }] }),
      });

      await expect(fetchLfsObjects(root, {})).resolves.toEqual({ fetched: 0, skipped: 1 });
      await expect(readFile(join(root, "a.png"), "utf8")).resolves.toBe(formatPointer(object));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
