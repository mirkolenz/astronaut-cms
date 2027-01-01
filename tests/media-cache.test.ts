import { stat } from "node:fs/promises";
import { join } from "pathe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "@/server/handler";
import { LocalStorage } from "@/server/storage/local";
import { API_MEDIA } from "@/shared/auth";
import { project } from "@tests/fixtures/project";
import { devServer } from "@tests/fixtures/dev-branch";
import type { DevBranch } from "@/server/storage/dev-branch";

// What the admin may keep, decided by the file rather than by the caller. The
// version makes a library file's URL change with its contents, so an address
// that names the bytes that came back can be cached for good, and an address
// that names something else must not be, which is the case a `?v` alone would
// get wrong.

const NAME = "astronaut-cms-cache-fixture.svg";
const BYTES = '<svg xmlns="http://www.w3.org/2000/svg" />';

let file: string;
let branch: DevBranch;

// Matches the local backend's own naming of its bytes, read off the file's metadata.
async function versionOf(): Promise<string> {
  const { size, mtimeMs } = await stat(file);

  return `${size}-${mtimeMs}`;
}

const get = (query: string, headers: HeadersInit = {}) =>
  handle(
    new Request(`http://localhost/cms${API_MEDIA}/repo/${NAME}${query}`, { headers }),
    undefined,
    branch,
  );

beforeEach(async () => {
  const rootDir = project({ [`src/assets/${NAME}`]: BYTES });

  file = join(rootDir, "src/assets", NAME);
  branch = await devServer(rootDir);
});

describe("media caching", () => {
  it("keeps an addressed file for good and anything else for minutes", async () => {
    const version = await versionOf();

    const addressed = await get(`?v=${version}`);
    const bare = await get("");
    // The case a check on the query parameter alone would get wrong: a caller
    // may append any `v` it likes, and only the file settles what it means.
    const wrong = await get("?v=not-this-file");

    expect(addressed.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(bare.headers.get("cache-control")).toBe("private, max-age=300");
    expect(wrong.headers.get("cache-control")).toBe("private, max-age=300");
    expect(bare.headers.get("etag")).toBe(`"${version}"`);
  });

  it("answers a revalidation with 304 and no body", async () => {
    const etag = `"${await versionOf()}"`;
    const response = await get("", { "if-none-match": etag });
    // A list, and a tag a proxy weakened, still name the same bytes.
    const listed = await get("", { "if-none-match": `"other", W/${etag}` });

    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    // A browser takes the headers of a 304 over into what it kept.
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(listed.status).toBe(304);
  });
});

// A media element asks for ranges, and Safari plays nothing that refuses them.
describe("media ranges", () => {
  it("rejects a malformed encoded path as a client error", async () => {
    const response = await handle(
      new Request(`http://localhost/cms${API_MEDIA}/repo/%`),
      undefined,
      branch,
    );

    expect(response.status).toBe(400);
  });

  it("answers one range with its bytes and where they sit", async () => {
    const response = await get("", { range: "bytes=1-4" });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 1-4/${BYTES.length}`);
    expect(await response.text()).toBe(BYTES.slice(1, 5));
  });

  it("answers a suffix range and refuses one past the end", async () => {
    const suffix = await get("", { range: "bytes=-3" });
    const past = await get("", { range: `bytes=${BYTES.length}-` });

    expect(await suffix.text()).toBe(BYTES.slice(-3));
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${BYTES.length}`);
  });
});

// A backend whose bytes live at a URL of their own. The route fetches them
// rather than redirecting, so the admin's CSP names no git host.
describe("media a backend names a download URL for", () => {
  const DESTINATION = "https://download.test/signed/x.svg";
  const PROXIED = "<svg />";

  function downloading(version?: string) {
    vi.spyOn(LocalStorage.prototype, "readMedia").mockResolvedValue({
      download: DESTINATION,
      ...(version && { version }),
    });

    const fetched: string[] = [];

    vi.stubGlobal("fetch", (input: string) => {
      fetched.push(input);

      return Promise.resolve(
        new Response(PROXIED, { headers: { "content-length": String(PROXIED.length) } }),
      );
    });

    return fetched;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("serves the bytes itself when the caller named the version that came back", async () => {
    const fetched = downloading("abc");
    const response = await get("?v=abc");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(PROXIED);
    expect(fetched).toEqual([DESTINATION]);
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    // Typed from the name rather than from the answer, and sandboxed, so an SVG
    // opened as a page of its own runs no script on the admin's origin.
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
  });

  // GitHub's download URL and GitLab's raw endpoint are relayed alike, and a
  // source that ignores the range is cut while streaming.
  it("cuts a range the source answered whole", async () => {
    downloading("abc");
    const response = await get("?v=abc", { range: "bytes=1-3" });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 1-3/${PROXIED.length}`);
    expect(await response.text()).toBe(PROXIED.slice(1, 4));
  });

  it("caches briefly a backend that cannot name its bytes, whatever the caller appended", async () => {
    const fetched = downloading();
    const response = await get("?v=abc");

    expect(response.status).toBe(200);
    expect(fetched).toEqual([DESTINATION]);
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(response.headers.has("etag")).toBe(false);
  });
});
