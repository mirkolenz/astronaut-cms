import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "@/server/storage/api";
import { ApiError } from "@/server/errors";
import { GitHubStorage } from "@/server/storage/github";
import { GitLabStorage } from "@/server/storage/gitlab";
import { getErrorStatus, StaleWriteError } from "@/server/storage/types";
import { changesetDigest } from "@/shared/digest";
import type { StorageOptions } from "@/server/storage/base";
import { client } from "virtual:astronaut-cms/server";
import { storageOptions } from "@tests/fixtures/storage";
import { formatPointer } from "@/server/lfs";
import { lfsObject } from "@tests/fixtures/lfs";

// The provider SDKs were 1.1 MB of runtime JavaScript for twenty-nine endpoints,
// so the CMS calls them over `fetch` instead. These pin what that hand-written
// client puts on the wire, which is the part an SDK used to get right for us.

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

const calls: Call[] = [];

function stubFetch(
  responses: Array<{
    status?: number;
    body?: unknown;
    headers?: Record<string, string>;
  }>,
) {
  let next = 0;

  vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) => {
    const {
      status = 200,
      body = {},
      headers = {},
    } = responses[Math.min(next++, responses.length - 1)] ?? {};

    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
    });

    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    );
  });
}

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

const options: StorageOptions = storageOptions(client.collections);

describe("ApiClient", () => {
  it("builds the URL, query and headers, and sends JSON only with a body", async () => {
    stubFetch([{ body: { ok: true } }]);

    const api = new ApiClient("https://api.example.com/v4/", { authorization: "Bearer t" });

    await api.json({ path: "/things", query: { page: 2, skip: undefined, flag: true } });

    expect(calls[0]?.url).toBe("https://api.example.com/v4/things?page=2&flag=true");
    expect(calls[0]?.headers.authorization).toBe("Bearer t");
    expect(calls[0]?.headers["content-type"]).toBeUndefined();

    await api.run({ path: "things", method: "POST", body: { a: 1 } });

    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.headers["content-type"]).toBe("application/json");
    expect(calls[1]?.body).toBe('{"a":1}');
  });

  // Every caller that branches on a provider failure reads the status off the
  // error, so a failed call has to carry it rather than becoming a generic throw.
  it("raises the provider's status and message", async () => {
    stubFetch([{ status: 409, body: { message: "Merge conflict" } }]);

    const error = await new ApiClient("https://api.example.com", {})
      .json({ path: "x" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(getErrorStatus(error)).toBe(409);
    expect((error as ApiError).message).toBe("Merge conflict");
  });

  it("sits out a short rate limit on a read once", async () => {
    stubFetch([{ status: 429, headers: { "retry-after": "0" } }, { body: { ok: true } }]);

    await expect(new ApiClient("https://api.example.com", {}).json({ path: "x" })).resolves.toEqual(
      {
        ok: true,
      },
    );
    expect(calls).toHaveLength(2);
  });
});

describe("GitHub requests", () => {
  const storage = () =>
    new GitHubStorage(
      { owner: "acme", repo: "site", branch: "main", publishMode: "direct", builds: "on-demand" },
      options,
      "ghu_token",
    );

  it("addresses the draft branch ref and lists only the collection's subtree", async () => {
    stubFetch([{ status: 404, body: { message: "Not Found" } }, { body: { tree: [] } }]);

    await storage().listEntries("posts");

    expect(calls[0]?.url).toBe("https://api.github.com/repos/acme/site/git/ref/heads/cms/alice");
    // The draft branch is absent, so the listing falls back to the default branch.
    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/git/trees/main:src/content/blog?recursive=1",
    );
    expect(calls[1]?.headers["x-github-api-version"]).toBe("2022-11-28");
  });

  // A media file's name routinely holds a space or a `#`, either of which would
  // address something other than the file if it reached the URL raw.
  it("encodes each path segment of a repository file", async () => {
    stubFetch([
      { status: 404, body: {} },
      { body: { type: "file", sha: "s", download_url: "https://raw.example/a" } },
    ]);

    await storage().readMedia("photos/a b#1.png");

    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/contents/src/assets/photos/a%20b%231.png?ref=main",
    );
    expect(calls[1]?.headers.accept).toBe("application/vnd.github.object+json");
  });

  // The entry is probed at the path its id spells, so no listing is needed.
  it("reads large file contents from the blob API", async () => {
    stubFetch([
      { status: 404, body: {} },
      { body: { type: "file", sha: "large", content: "", encoding: "none" } },
      {
        body: {
          content: btoa("---\ntitle: Large\n---\n\nBody\n"),
          encoding: "base64",
        },
      },
    ]);

    const entry = await storage().getEntry("posts", "large");

    expect(entry.data).toEqual({ title: "Large" });
    expect(entry.body).toBe("\nBody\n");
    expect(calls[2]?.url).toBe("https://api.github.com/repos/acme/site/git/blobs/large");
  });

  it("refuses a file that is not UTF-8 rather than corrupting it", async () => {
    stubFetch([
      { status: 404, body: {} },
      { body: { type: "file", sha: "s", content: btoa("\xff\xfe"), encoding: "base64" } },
    ]);

    await expect(storage().getEntry("posts", "binary")).rejects.toThrow(/not UTF-8/);
  });

  // Two writes of one editor race for the ref, so the loser rebuilds on the new tip.
  it("rebuilds a commit whose branch moved while it was made", async () => {
    stubFetch([
      { body: {} },
      { body: { object: { sha: "parent" } } },
      { body: { tree: { sha: "tree" } } },
      { body: { sha: "tree2" } },
      { body: { sha: "commit" } },
      { status: 422, body: { message: "Update is not a fast forward" } },
      { body: { object: { sha: "moved" } } },
      { body: { tree: { sha: "tree" } } },
      { body: { sha: "tree3" } },
      { body: { sha: "commit2" } },
      { body: {} },
    ]);

    await storage().deleteMedia("a.png");

    expect(JSON.parse(calls[9]?.body ?? "")).toMatchObject({ parents: ["moved"] });
    expect(calls[10]).toMatchObject({ method: "PATCH", body: '{"sha":"commit2"}' });
  });

  it("does not turn a failed repository listing into an empty repository", async () => {
    stubFetch([
      { status: 404, body: {} },
      { status: 503, body: { message: "Unavailable" } },
    ]);

    await expect(storage().listEntries("posts")).rejects.toMatchObject({ status: 503 });
  });

  it("refuses a truncated repository tree instead of hiding its remaining files", async () => {
    stubFetch([
      { status: 404, body: {} },
      {
        body: {
          tree: [{ type: "blob", path: "src/content/blog/a.md", sha: "a" }],
          truncated: true,
        },
      },
    ]);

    await expect(storage().listEntries("posts")).rejects.toThrow(/incomplete tree/);
  });

  it("does not report a discarded branch when the provider failed to delete it", async () => {
    stubFetch([
      { body: {} },
      { body: [] },
      { status: 503, body: { message: "Unavailable" } },
      { body: {} },
    ]);

    await expect(storage().discard()).rejects.toMatchObject({ status: 503 });
  });

  it("checks the source and destination against the same parent before moving media", async () => {
    stubFetch([
      { body: {} },
      { body: { type: "file", sha: "source" } },
      { body: { object: { sha: "parent" } } },
      { body: { type: "file", sha: "changed" } },
      { status: 404, body: {} },
      { body: { tree: { sha: "tree" } } },
    ]);

    await expect(storage().renameMedia("source.png", "target.png")).rejects.toBeInstanceOf(
      StaleWriteError,
    );
    expect(calls[3]?.url).toContain("contents/src/assets/source.png?ref=parent");
    expect(calls[4]?.url).toContain("contents/src/assets/target.png?ref=parent");
    expect(calls).not.toContainEqual(
      expect.objectContaining({ method: "POST", url: expect.stringContaining("/git/trees") }),
    );
  });

  // Hosts report a deployment as either kind, and a skipped run says nothing.
  it("reads the branch head's commit statuses and check runs", async () => {
    stubFetch([
      {
        body: {
          commit: {
            sha: "abc",
            commit: { message: "Build preview", tree: { sha: "tree" }, committer: { date: "" } },
          },
        },
      },
      {
        body: {
          statuses: [{ context: "netlify/site", state: "error", target_url: "https://log" }],
        },
      },
      {
        body: {
          check_runs: [
            {
              name: "Workers Builds",
              status: "in_progress",
              conclusion: null,
              details_url: null,
            },
            {
              name: "lint",
              status: "completed",
              conclusion: "skipped",
              details_url: null,
            },
          ],
        },
      },
    ]);

    expect(await storage().getDeployment("preview")).toEqual({
      state: "failure",
      url: "https://log",
    });
    expect(calls[0]?.url).toBe("https://api.github.com/repos/acme/site/branches/cms/alice");
    expect(calls[1]?.url).toBe("https://api.github.com/repos/acme/site/commits/cms%2Falice/status");
  });

  // Drafts are skipped, so a build needs a commit without the marker on top.
  it("starts a build with an empty commit on a skipped draft", async () => {
    stubFetch([
      {
        body: {
          commit: {
            sha: "head",
            commit: {
              message: "[skip ci] Update posts/a",
              tree: { sha: "tree" },
              committer: { date: "" },
            },
          },
        },
      },
      { body: { sha: "build" } },
      { body: {} },
    ]);

    await storage().buildBranch();

    expect(calls[0]?.url).toBe("https://api.github.com/repos/acme/site/branches/cms/alice");
    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({
      message: "Build preview",
      tree: "tree",
      parents: ["head"],
    });
    expect(calls[2]).toMatchObject({ method: "PATCH", body: '{"sha":"build"}' });
  });

  it("adds no build commit on a head that builds already", async () => {
    stubFetch([
      {
        body: {
          commit: {
            sha: "head",
            commit: { message: "Build preview", tree: { sha: "tree" }, committer: { date: "" } },
          },
        },
      },
    ]);

    await storage().buildBranch();

    expect(calls).toHaveLength(1);
  });

  it("distinguishes a missing file list from an empty changeset", async () => {
    stubFetch([{ body: {} }, { body: { behind_by: 0 } }]);

    await expect(storage().getChanges()).rejects.toMatchObject({ code: "upstream" });
  });

  // The compare API stops at its file limit, so the trees are told apart instead, which writes nothing.
  it("diffs the trees of a changeset past the compare limit", async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({
      filename: `f${index}`,
      status: "modified",
      patch: `+${index}`,
      sha: `n${index}`,
    }));
    const tree = (blobs: Record<string, string>) => ({
      body: { tree: Object.entries(blobs).map(([path, sha]) => ({ type: "blob", path, sha })) },
    });

    stubFetch([
      { body: {} },
      { body: { behind_by: 0, merge_base_commit: { sha: "base" }, files } },
      tree({ keep: "k", gone: "g", f0: "o0" }),
      tree({ keep: "k", f0: "n0", f1: "n1" }),
    ]);

    await expect(storage().getChanges()).resolves.toEqual([
      { path: "f0", kind: "modified", patch: "+0", version: "n0" },
      { path: "f1", kind: "added", patch: "+1", version: "n1" },
      { path: "gone", kind: "deleted", patch: undefined, version: "g" },
    ]);
    expect(calls[2]?.url).toBe("https://api.github.com/repos/acme/site/git/trees/base?recursive=1");
    expect(calls.map((call) => call.method)).toEqual(["GET", "GET", "GET", "GET"]);
  });

  // A collection inside another's directory is read from that directory's listing.
  it("lists a subtree two collections read from once", async () => {
    const nested = { ...client.collections.posts!, name: "all", loaderBase: "src/content" };

    stubFetch([
      { status: 404, body: {} },
      { body: { tree: [{ type: "blob", path: "blog/a.md", sha: "a" }] } },
    ]);

    const github = new GitHubStorage(
      { owner: "acme", repo: "site", branch: "main", publishMode: "direct", builds: "on-demand" },
      storageOptions({ ...client.collections, all: nested }),
      "ghu_token",
    );
    const [posts, all] = await Promise.all([
      github.listEntries("posts"),
      github.listEntries("all"),
    ]);

    expect(posts.map((entry) => entry.id)).toEqual(["a"]);
    expect(all.map((entry) => entry.id)).toEqual(["blog/a"]);
    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/git/trees/main:src/content?recursive=1",
    );
    expect(calls).toHaveLength(2);
  });

  // GitHub's default squash message lists the branch's commits, markers included,
  // and the merge is pinned to the head whose changes the editor reviewed.
  it("publishes the reviewed head with its own squash message", async () => {
    const head = {
      body: {
        commit: {
          sha: "head",
          commit: { message: "Update", tree: { sha: "tree" }, committer: { date: "" } },
        },
      },
    };
    const files = [{ filename: "src/content/blog/a.md", status: "added", patch: "+a", sha: "a" }];
    const digest = await changesetDigest([
      { path: "src/content/blog/a.md", kind: "added", patch: "+a", version: "a" },
    ]);

    stubFetch([head, { body: { behind_by: 0, files } }]);

    await expect(storage().publish("stale")).rejects.toMatchObject({ code: "staleChangeset" });
    expect(calls.map((call) => call.method)).not.toContain("PUT");

    calls.length = 0;
    stubFetch([
      head,
      { body: { behind_by: 0, files } },
      { body: [] },
      { body: { number: 7, title: "CMS draft", html_url: "https://pr" } },
      { body: {} },
      { body: [] },
      { body: {} },
    ]);

    await storage().publish(digest);

    expect(calls[1]?.url).toBe("https://api.github.com/repos/acme/site/compare/main...head");
    expect(new URL(calls[2]!.url).searchParams.get("base")).toBe("main");
    expect(calls[4]?.url).toBe("https://api.github.com/repos/acme/site/pulls/7/merge");
    expect(JSON.parse(calls[4]?.body ?? "")).toMatchObject({
      merge_method: "squash",
      commit_message: "Published with Astronaut CMS.",
      sha: "head",
    });
  });
});

describe("GitHub with Git LFS", () => {
  const storage = () =>
    new GitHubStorage(
      { owner: "acme", repo: "site", branch: "main", publishMode: "direct", builds: "on-demand" },
      options,
      "ghu_token",
    );
  const bytes = new TextEncoder().encode("png bytes");
  const object = lfsObject(bytes);
  const pointer = formatPointer(object);
  const batch = (actions: Record<string, { href: string }>) => ({
    body: { objects: [{ oid: object.oid, size: object.size, actions }] },
  });

  // What `git lfs` would push: the object to the LFS server, the pointer to the tree.
  it("uploads a tracked file to LFS and commits its pointer", async () => {
    stubFetch([
      { status: 404, body: {} },
      {
        body: { type: "file", sha: "g", content: btoa("*.png filter=lfs\n"), encoding: "base64" },
      },
      batch({ upload: { href: "https://storage.example/put" } }),
      { body: {} },
      { body: { sha: "blob" } },
      { body: { object: { sha: "parent" } } },
      { status: 404, body: {} },
      { body: { tree: { sha: "tree" } } },
      { body: { sha: "tree2" } },
      { body: { sha: "commit" } },
      { body: {} },
    ]);

    await storage().uploadMedia(
      "a.png",
      { body: new Blob([bytes]).stream(), size: object.size, sha256: object.oid },
      false,
    );

    expect(calls[2]).toMatchObject({
      url: "https://github.com/acme/site.git/info/lfs/objects/batch",
      method: "POST",
    });
    expect(calls[3]).toMatchObject({ url: "https://storage.example/put", method: "PUT" });
    expect(calls[4]?.url).toBe("https://api.github.com/repos/acme/site/git/blobs");
    expect(JSON.parse(calls[4]?.body ?? "")).toEqual({
      content: btoa(pointer),
      encoding: "base64",
    });
    expect(JSON.parse(calls[9]?.body ?? "")).toMatchObject({
      message: expect.stringMatching(/^\[skip ci\] /),
    });
  });

  it("downloads a tracked file from its object rather than its pointer", async () => {
    stubFetch([
      { status: 404, body: {} },
      {
        body: {
          type: "file",
          sha: "p",
          content: btoa(pointer),
          encoding: "base64",
          download_url: "https://raw.example/a.png",
        },
      },
      batch({ download: { href: "https://storage.example/get" } }),
    ]);

    await expect(storage().readMedia("a.png")).resolves.toEqual({
      download: "https://storage.example/get",
      version: "p",
    });
  });
});

describe("GitLab requests", () => {
  const storage = () =>
    new GitLabStorage(
      {
        project: "group/site",
        branch: "main",
        instanceUrl: "https://gitlab.com",
        publishMode: "direct",
        builds: "on-demand",
      },
      options,
      "glpat",
    );

  it("encodes the project path as one segment", async () => {
    stubFetch([{ status: 404, body: {} }, { body: [] }]);

    await storage().listEntries("posts");

    expect(calls[0]?.url).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsite/repository/branches/cms%2Falice",
    );
  });

  // GitLab pages this endpoint, so a repository larger than one page would
  // otherwise be listed down to its first hundred files.
  it("follows the tree listing across pages", async () => {
    stubFetch([
      { status: 404, body: {} },
      {
        body: [{ type: "blob", path: "src/content/blog/a.md", id: "a" }],
        headers: { "x-next-page": "2" },
      },
      { body: [{ type: "blob", path: "src/content/blog/b.md", id: "b" }] },
    ]);

    const entries = await storage().listEntries("posts");

    expect(calls[1]?.url).toContain("page=1");
    expect(calls[2]?.url).toContain("page=2");
    expect(entries.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  // GitLab answers 404 for a path that does not exist, as a new collection's directory.
  it("lists a missing directory as empty", async () => {
    stubFetch([
      { status: 404, body: {} },
      { status: 404, body: { message: "404 Tree Not Found" } },
    ]);

    await expect(storage().listEntries("posts")).resolves.toEqual([]);
  });

  it("refuses partial changesets before review", async () => {
    stubFetch([{ body: {} }, { body: { compare_timeout: true, diffs: [] } }]);

    await expect(storage().getChanges()).rejects.toMatchObject({ code: "upstream" });
  });

  it("leaves merge requests from forks or to other targets alone on discard", async () => {
    const mr = { source_branch: "cms/alice", target_branch: "main", target_project_id: 1 };
    stubFetch([
      { body: {} },
      {
        body: [
          { ...mr, source_project_id: 2 },
          { ...mr, source_project_id: 1, target_branch: "other" },
        ],
      },
      { body: {} },
    ]);

    await storage().discard();

    expect(new URL(calls[1]!.url).searchParams.get("target_branch")).toBe("main");
    expect(calls.map(({ method }) => method)).toEqual(["GET", "GET", "DELETE"]);
  });

  // Closing is what any member may do, deleting is the owner's alone.
  it("closes the transient merge request of a failed update", async () => {
    stubFetch([
      { body: {} },
      { body: { commits: [{}] } },
      { body: { iid: 3 } },
      { status: 405, body: { message: "Method Not Allowed" } },
      { body: { detailed_merge_status: "mergeable" } },
      { body: {} },
    ]);

    await expect(storage().update()).rejects.toMatchObject({ status: 405 });
    expect(calls[5]).toMatchObject({ method: "PUT", body: '{"state_event":"close"}' });
  });

  // The tree API reports no sizes, so they are read from GraphQL, the file's own
  // size standing in where the blob is an LFS pointer.
  it("reports media sizes from GraphQL", async () => {
    stubFetch([
      { status: 404, body: {} },
      { body: [{ type: "blob", path: "src/assets/logo.png", id: "l" }] },
      {
        body: {
          data: {
            project: {
              repository: {
                blobs: { nodes: [{ path: "src/assets/logo.png", size: "130", rawSize: "4096" }] },
              },
            },
          },
        },
      },
    ]);

    await expect(storage().listMedia()).resolves.toEqual([
      { path: "logo.png", size: 4096, version: "l" },
    ]);
    expect(calls[2]).toMatchObject({ url: "https://gitlab.com/api/graphql", method: "POST" });
  });

  // One batched lookup of the paths asked about, never the paged tree walk.
  it("checks media existence without listing the library", async () => {
    stubFetch([
      { status: 404, body: {} },
      {
        body: {
          data: {
            project: {
              repository: {
                blobs: { nodes: [{ path: "src/assets/logo.png", size: "130", rawSize: "4096" }] },
              },
            },
          },
        },
      },
    ]);

    await expect(storage().existingMedia(["logo.png", "missing.png"])).resolves.toEqual(
      new Set(["logo.png"]),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ url: "https://gitlab.com/api/graphql", method: "POST" });
  });

  it("does not turn a failed repository listing into an empty repository", async () => {
    stubFetch([
      { status: 404, body: {} },
      { status: 503, body: { message: "Unavailable" } },
    ]);

    await expect(storage().listEntries("posts")).rejects.toMatchObject({ status: 503 });
  });
  // Relayed like GitHub's proxied download: the range is forwarded, and a 206
  // is passed through as it came.
  it("streams a media range with the range forwarded", async () => {
    stubFetch([
      { status: 404, body: {} },
      { status: 206, headers: { "content-range": "bytes 0-1/10" } },
    ]);

    const content = await storage().readMedia("films/teaser.png", { start: 0, end: 1 });

    expect(calls[1]?.headers.range).toBe("bytes=0-1");
    // Answered with the object where the file is an LFS pointer.
    expect(calls[1]?.url).toContain("lfs=true");
    expect(content).toMatchObject({
      partial: { status: 206, contentRange: "bytes 0-1/10" },
    });
  });

  // GitLab resolves `lfs` from its own LFS server alone and answers 404 for an object kept elsewhere.
  it("reads the statuses of the branch head's commit, none without a branch", async () => {
    stubFetch([
      { body: { commit: { id: "abc", message: "Publish", committed_date: "" } } },
      {
        body: [
          { name: "deploy", status: "running", target_url: null },
          { name: "approve", status: "manual", target_url: null },
        ],
      },
    ]);

    expect(await storage().getDeployment("production")).toEqual({ state: "pending" });
    expect(calls[0]?.url).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsite/repository/branches/main",
    );
    expect(calls[1]?.url).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsite/repository/commits/abc/statuses?per_page=100",
    );

    stubFetch([{ status: 404, body: { message: "404 Branch Not Found" } }]);

    expect(await storage().getDeployment("preview")).toBeNull();
  });

  it("starts a build with an empty commit on a skipped draft", async () => {
    stubFetch([{ body: { commit: { message: "[skip ci] Update posts/a" } } }, { body: {} }]);

    await storage().buildBranch();

    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({
      branch: "cms/alice",
      commit_message: "Build preview",
      actions: [],
      allow_empty: true,
    });
  });
});
