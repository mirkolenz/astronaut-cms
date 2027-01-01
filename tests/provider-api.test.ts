import { z } from "astro/zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, Base64Content } from "@/server/storage/api";
import { ApiError } from "@/server/errors";
import { blobSha } from "@/server/digest";
import { GitHubStorage } from "@/server/storage/github";
import { GitLabStorage } from "@/server/storage/gitlab";
import { commitMessage } from "@/server/storage/authorship";
import { getErrorStatus, MergeConflictError, StaleWriteError } from "@/server/storage/types";
import { changesetDigest } from "@/server/digest";
import type { StorageOptions } from "@/server/storage/base";
import { client } from "virtual:astronaut-cms/server";
import { storageOptions } from "@tests/fixtures/storage";
import { globCollection } from "@tests/fixtures/collections";
import { formatPointer } from "@/server/lfs";
import { dispatch, type CmsCall } from "@/server/operations";
import { referrersOf } from "@/shared/reference-scan";
import { context, scanContext } from "@tests/fixtures/context";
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

  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    const {
      status = 200,
      body = {},
      headers = {},
    } = responses[Math.min(next++, responses.length - 1)] ?? {};

    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    };

    // Recorded before the body is read, so the calls keep the order they were made in.
    calls.push(call);

    if (init?.body) call.body = await new Response(init.body).text();

    // A 304 may not carry a body.
    return new Response(status === 304 ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  });
}

const PNG_SHA256 = lfsObject(new TextEncoder().encode("png")).oid;

// The fetch stub answers with JSON, so a stored file is these quoted bytes.
const STORED = JSON.stringify("png");

// A create whose response was lost is sent again, finding what it wrote.
const createStored = (storage: GitHubStorage | GitLabStorage) =>
  storage.uploadMedia(
    "a.png",
    {
      body: new Blob([STORED]).stream(),
      size: STORED.length,
      sha256: lfsObject(new TextEncoder().encode(STORED)).oid,
    },
    false,
  );

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

const options: StorageOptions = storageOptions(client.collections);
const githubCommit = (sha: string | null, message: string, parent?: string) =>
  sha && {
    oid: sha,
    message,
    committedDate: "2026-01-01T00:00:00Z",
    // A build commit has the tree of the commit below it.
    tree: { oid: parent ?? sha },
    parents: { nodes: parent ? [{ oid: parent }] : [] },
  };
/** What one query finds for each object it asks for. */
const githubObjects = <T>(...objects: T[]) => ({
  body: {
    data: { repository: Object.fromEntries(objects.map((object, index) => [`f${index}`, object])) },
  },
});
/** The heads of the draft and the default branch, in the order the query asks for them. */
const githubHeads = (draft: string | null, base = "main", message = "Update", parent?: string) =>
  githubObjects(githubCommit(draft, message, parent), githubCommit(base, "Update"));
const gitlabHeads = (draft: string | null, base = "main", message = "Update") => {
  const commit = (sha: string) => ({ sha, message, committedDate: "2026-01-01T01:00:00+01:00" });
  const repository = { draft: draft && commit(draft), base: commit(base) };

  return { body: { data: { project: { repository } } } };
};
const trackedChange = {
  filename: "src/content/blog/a.md",
  status: "added",
  patch: "+a",
  sha: "a",
};
/** What GitHub answers to the deletion of the draft branch, or to one it declines. */
const githubDeletion = (declined?: string) => [
  { body: { data: { repository: { id: "R_1" } } } },
  { body: { data: { updateRefs: null }, ...(declined && { errors: [{ message: declined }] }) } },
];
const draftDeletion = {
  repositoryId: "R_1",
  refUpdates: [
    { name: "refs/heads/cms/alice", beforeOid: "head", afterOid: "0".repeat(40), force: true },
  ],
};
const draftComparison = {
  body: { behind_by: 0, merge_base_commit: { sha: "base" }, files: [trackedChange] },
};

/** The files a versioned blob query finds, with the last commit of each. */
const gitlabFiles = (commits: Record<string, string>) => ({
  body: {
    data: {
      project: {
        repository: {
          blobs: { nodes: Object.keys(commits).map((path) => ({ path, size: "1" })) },
          ...Object.fromEntries(Object.values(commits).map((sha, index) => [`c${index}`, { sha }])),
        },
      },
    },
  },
});

describe("ApiClient", () => {
  it("builds the URL, query and headers, and sends JSON only with a body", async () => {
    stubFetch([{ body: { ok: true } }]);

    const api = new ApiClient("https://api.example.com/v4/", { authorization: "Bearer t" });

    await api.run({ path: "/things", query: { page: 2, skip: undefined, flag: true } });

    expect(calls[0]?.url).toBe("https://api.example.com/v4/things?page=2&flag=true");
    expect(calls[0]?.headers.authorization).toBe("Bearer t");
    expect(calls[0]?.headers["content-type"]).toBeUndefined();

    await api.run({ path: "things", method: "POST", body: { a: 1 } });

    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.headers["content-type"]).toBe("application/json");
    expect(calls[1]?.body).toBe('{"a":1}');
  });

  // Encoded as the file arrives, at any chunk boundaries, and spent with its one attempt.
  it("streams a file into its JSON body once, leaving a rate limit to its sender", async () => {
    stubFetch([{ status: 429, headers: { "retry-after": "1" } }]);

    const bytes = new Uint8Array(100_000).map((_, index) => index);
    const source = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          let start = 0;

          for (const length of [1, 1, 2, 4, 5, 0, 7, bytes.length]) {
            controller.enqueue(bytes.slice(start, start + length));
            start += length;
          }

          controller.close();
        },
      });
    const file = new Base64Content(source, bytes.length);
    const expected = JSON.stringify({ content: bytes.toBase64(), b: "ü" });

    await expect(
      new ApiClient("https://api.example.com", {}).run({
        path: "blobs",
        method: "POST",
        body: { content: file, b: "ü" },
      }),
    ).rejects.toMatchObject({ status: 429, retryAfter: 1 });

    expect(calls.map(({ body }) => body)).toEqual([expected]);
    expect(calls[0]?.headers["content-length"]).toBe(
      String(new TextEncoder().encode(expected).length),
    );
  });

  // Every caller that branches on a provider failure reads the status off the
  // error, so a failed call has to carry it rather than becoming a generic throw.
  it("raises the provider's status and message", async () => {
    stubFetch([{ status: 409, body: { message: "Merge conflict" } }]);

    const error = await new ApiClient("https://api.example.com", {})
      .run({ path: "x" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(getErrorStatus(error)).toBe(409);
    expect(error).toMatchObject({ message: "Merge conflict" });
  });

  it("follows a next link only where a link's rel names it", async () => {
    stubFetch([
      { body: [1], headers: { link: '<https://api.example.com/x?page=2>; rel="next last"' } },
      {
        body: [2],
        headers: { link: '<https://api.example.com/x?page=1>; rel="prev"; title="next"' },
      },
    ]);

    await expect(
      new ApiClient("https://api.example.com", {}).pages(
        z.array(z.number()),
        { path: "x" },
        (page) => page,
      ),
    ).resolves.toEqual([1, 2]);
    expect(calls).toHaveLength(2);
  });

  it("refuses a malformed page instead of returning a partial listing", async () => {
    stubFetch([{ body: [1], headers: { "x-next-page": "2" } }, { body: ["2"] }]);
    const api = new ApiClient("https://api.example.com", {});

    await expect(
      api.pages(z.array(z.number()), { path: "x" }, (page) => page),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("sits out a short rate limit on a read once", async () => {
    stubFetch([{ status: 429, headers: { "retry-after": "0" } }, { body: { ok: true } }]);

    await expect(
      new ApiClient("https://api.example.com", {}).json(z.object({ ok: z.boolean() }), {
        path: "x",
      }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(calls).toHaveLength(2);
  });

  // GitHub bans who keeps asking, and reports a spent GraphQL quota with a 200, apart from the REST one.
  it("holds back a token whose quota is spent until it resets", async () => {
    const spent = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600),
    };
    const client = (token: string) =>
      new ApiClient(
        "https://api.example.com",
        { authorization: token },
        "https://api.example.com/graphql",
      );
    const query = (token: string) => client(token).graphql(z.object({}), "{ a }", {});
    const limited = { status: 429, retryAfter: expect.closeTo(600, -1) };

    stubFetch([
      { body: { errors: [{ message: "API rate limit exceeded" }] }, headers: spent },
      { status: 403, headers: spent },
      { body: { data: {} } },
    ]);

    await expect(query("limited")).rejects.toMatchObject(limited);
    await expect(query("limited")).rejects.toMatchObject(limited);
    expect(calls).toHaveLength(1);

    await expect(client("limited").run({ path: "x" })).rejects.toMatchObject(limited);
    await expect(client("limited").run({ path: "x" })).rejects.toMatchObject(limited);
    expect(calls).toHaveLength(2);

    await expect(query("other")).resolves.toEqual({});
  });

  it("keeps a long limit when a shorter one is reported after it", async () => {
    const client = new ApiClient("https://api.example.com", { authorization: "both" });
    const limit = (seconds: string) => ({
      status: 429,
      headers: { "ratelimit-limit": "100", "retry-after": seconds },
    });

    stubFetch([limit("600"), limit("60")]);
    await Promise.allSettled([client.run({ path: "a" }), client.run({ path: "b" })]);

    await expect(client.run({ path: "c" })).rejects.toMatchObject({
      retryAfter: expect.closeTo(600, -1),
    });
    expect(calls).toHaveLength(2);
  });
});

const githubStorage = (settings = options) =>
  new GitHubStorage(
    {
      owner: "acme",
      repo: "site",
      branch: "main",
      builds: "on-demand",
      deploymentChecks: ["netlify/site"],
    },
    settings,
    "ghu_token",
  );

const gitlabStorage = (settings = options) =>
  new GitLabStorage(
    {
      project: "group/site",
      branch: "main",
      instanceUrl: "https://gitlab.com",
      builds: "on-demand",
      deploymentChecks: ["deploy"],
    },
    settings,
    "glpat",
  );

it("refuses a deletion at GitHub once the draft moved past its scan", async () => {
  stubFetch([
    githubHeads("head"),
    { body: { sha: "tree" } },
    { body: { sha: "commit" } },
    { status: 422, body: { message: "Update is not a fast forward" } },
    githubHeads("newer"),
  ]);

  const storage = githubStorage();

  await storage.buildOn("head");
  await expect(storage.deleteMedia("a.png")).rejects.toMatchObject({ code: "staleReferences" });
  expect(calls).toHaveLength(5);
});

const providers = [
  ["GitHub", githubStorage],
  ["GitLab", gitlabStorage],
] as const;

it.each(providers)("%s lists literal siblings with one directory read", async (name, storage) => {
  const posts = globCollection(["a.md", "b.md"], "legal");
  const files = ["a.md", "b.md", "other.md"].map((path) => ({
    path,
    type: "blob",
    mode: "100644",
  }));
  const github = name === "GitHub";

  stubFetch([
    github ? githubHeads(null, "legal") : gitlabHeads(null, "legal"),
    {
      body: github
        ? { tree: files.map((file) => ({ ...file, sha: file.path })) }
        : files.map((file) => ({ ...file, id: file.path, path: `legal/${file.path}` })),
    },
  ]);

  const entries = await storage(storageOptions({ posts })).listEntries("posts");

  expect(entries.map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(calls).toHaveLength(2);
});

it.each(providers)("%s reports a failed repository listing", async (_, storage) => {
  stubFetch([{ status: 503, body: { message: "Unavailable" } }]);

  await expect(storage().listEntries("posts")).rejects.toMatchObject({ status: 503 });
});

describe("GitHub requests", () => {
  const storage = githubStorage;

  it("reads both branch heads at once and lists only the collection's subtree", async () => {
    stubFetch([githubHeads(null), { body: { tree: [] } }]);

    await storage().listEntries("posts");

    expect(calls[0]?.url).toBe("https://api.github.com/graphql");
    expect(JSON.parse(calls[0]?.body ?? "").variables).toMatchObject({
      f0: "refs/heads/cms/alice",
      f1: "refs/heads/main",
    });
    // The draft branch is absent, so the listing reads the default branch's head commit.
    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/git/trees/main:src/content/blog?recursive=1",
    );
    expect(calls[1]?.headers["x-github-api-version"]).toBe("2026-03-10");
  });

  // A media file's name routinely holds a space or a `#`, either of which would
  // address something other than the file if it reached the URL raw.
  it("encodes each path segment of a repository file", async () => {
    stubFetch([
      githubHeads(null),
      { body: { type: "file", sha: "s", download_url: "https://raw.example/a" } },
    ]);

    await storage().readMedia("photos/a b#1.png");

    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/contents/src/assets/photos/a%20b%231.png?ref=main",
    );
    expect(calls[1]?.headers.accept).toBe("application/vnd.github.object+json");
  });

  // The entry is found at the path its id spells.
  it("reads large file contents from the blob API", async () => {
    stubFetch([
      githubHeads(null),
      { body: { tree: [{ type: "blob", path: "large.md", mode: "100644", sha: "large" }] } },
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
    expect(entry.body).toBe("Body");
    expect(calls[2]?.headers.accept).toBe("application/vnd.github.object+json");
    expect(calls[3]?.url).toBe("https://api.github.com/repos/acme/site/git/blobs/large");
  });

  it("refuses a file that is not UTF-8 rather than corrupting it", async () => {
    stubFetch([
      githubHeads(null),
      { body: { tree: [{ type: "blob", path: "binary.md", mode: "100644", sha: "binary" }] } },
      { body: { type: "file", sha: "s", content: btoa("\xff\xfe"), encoding: "base64" } },
    ]);

    await expect(storage().getEntry("posts", "binary")).rejects.toThrow(/not UTF-8/);
  });

  it("accepts a create of the bytes already there, and refuses other ones", async () => {
    const attempt = (existing: string) => {
      stubFetch([
        githubHeads(null),
        { status: 404, body: {} },
        { body: { sha: "blob" } },
        githubObjects({ oid: "a" }),
        // An unmet precondition is looked at again, through the listing that follows a symlink.
        { body: { tree: [{ type: "blob", path: "a.png", mode: "100644", sha: "a" }] } },
        githubHeads(null),
        { body: { type: "file", sha: "a", content: btoa(existing), encoding: "base64" } },
      ]);

      return createStored(storage());
    };

    await expect(attempt(STORED)).resolves.toBeUndefined();
    await expect(attempt(JSON.stringify("gif"))).rejects.toMatchObject({ code: "occupied" });
  });

  // Two writes of one editor race for the ref, so the loser rebuilds on the new tip.
  it("rebuilds a commit whose branch moved while it was made", async () => {
    stubFetch([
      githubHeads("parent"),
      { body: { sha: "tree2" } },
      { body: { sha: "commit" } },
      { status: 422, body: { message: "Update is not a fast forward" } },
      githubHeads("moved"),
      { body: { sha: "tree3" } },
      { body: { sha: "commit2" } },
      { body: {} },
    ]);

    await storage().deleteMedia("a.png");

    expect(JSON.parse(calls.at(-2)?.body ?? "")).toMatchObject({ parents: ["moved"] });
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: '{"sha":"commit2"}' });
  });

  it("refuses a truncated repository tree instead of hiding its remaining files", async () => {
    stubFetch([
      githubHeads(null),
      {
        body: {
          tree: [{ type: "blob", mode: "100644", path: "src/content/blog/a.md", sha: "a" }],
          truncated: true,
        },
      },
    ]);

    await expect(storage().listEntries("posts")).rejects.toThrow(/incomplete tree/);
  });

  it("discards only the reviewed draft, by deleting its branch", async () => {
    stubFetch([githubHeads("head"), draftComparison]);

    await expect(storage().discard("older revision")).rejects.toMatchObject({
      code: "staleChangeset",
    });
    expect(calls.map(({ method }) => method)).toEqual(["POST", "GET"]);

    calls.length = 0;
    const digest = changesetDigest(
      [{ path: trackedChange.filename, kind: "added" }],
      "head",
      "base",
    );
    // A save that lands before the deletion is kept.
    stubFetch([
      githubHeads("head"),
      draftComparison,
      ...githubDeletion("Reference was updated"),
      githubHeads("newer"),
    ]);

    await expect(storage().discard(digest)).rejects.toMatchObject({ code: "staleChangeset" });

    stubFetch([githubHeads("head"), draftComparison, ...githubDeletion()]);

    await storage().discard(digest);

    expect(JSON.parse(calls.at(-1)?.body ?? "").variables.input).toEqual(draftDeletion);
  });

  it("discards one change by committing the published blobs back", async () => {
    const [from, to, other] = ["a", "b", "c"].map((name) => `src/content/blog/${name}.md`);
    const listing = (...files: [string, string][]) => ({
      body: { tree: files.map(([path, sha]) => ({ type: "blob", mode: "100644", path, sha })) },
    });
    const digest = changesetDigest(
      [
        { path: to!, kind: "renamed", previousPath: from },
        { path: other!, kind: "added" },
      ],
      "head",
      "base",
    );

    stubFetch([
      githubHeads("head"),
      {
        body: {
          ...draftComparison.body,
          files: [
            { filename: to, status: "renamed", previous_filename: from },
            { filename: other, status: "added" },
          ],
        },
      },
      listing(["a.md", "old"]),
      listing(["b.md", "new"]),
      githubObjects({ oid: "new" }, null),
      { body: { sha: "tree2" } },
      { body: { sha: "commit" } },
      { body: {} },
    ]);

    await storage().discard(digest, to);

    expect(JSON.parse(calls.at(-3)?.body ?? "").tree).toEqual([
      { path: to, mode: "100644", type: "blob", sha: null },
      { path: from, mode: "100644", type: "blob", sha: "old" },
    ]);
  });

  it("retrieves a verified raster image from the reviewed commit", async () => {
    const path = "src/assets/photo.gif";
    const pixels = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const digest = changesetDigest([{ path, kind: "added" }], "head", "base");
    stubFetch([
      githubHeads("head"),
      {
        body: { ...draftComparison.body, files: [{ filename: path, status: "added", sha: "gif" }] },
      },
      { body: { type: "file", sha: "gif", size: 42, content: pixels, encoding: "base64" } },
    ]);

    await expect(storage().getChangeDetail(path, digest)).resolves.toMatchObject({
      after: {
        url: "https://github.com/acme/site/blob/head/src/assets/photo.gif",
        image: `data:image/gif;base64,${pixels}`,
        size: atob(pixels).length,
      },
    });
    expect(calls[2]?.url).toBe(
      "https://api.github.com/repos/acme/site/contents/src/assets/photo.gif?ref=head",
    );
  });

  it("checks a move again against the parent it is rebuilt on", async () => {
    const listing = (sha: string) => ({
      body: { tree: [{ type: "blob", mode: "100644", path: "source.png", sha }] },
    });

    stubFetch([
      githubHeads("parent"),
      { status: 404 },
      listing("source"),
      githubObjects({ oid: "source" }, null),
      { body: { sha: "tree2" } },
      { body: { sha: "commit" } },
      { status: 422, body: { message: "Update is not a fast forward" } },
      githubHeads("moved"),
      githubObjects({ oid: "changed" }, null),
      listing("changed"),
    ]);

    await expect(storage().renameMedia("source.png", "target.png")).rejects.toBeInstanceOf(
      StaleWriteError,
    );
    expect(calls[2]?.url).toBe(
      "https://api.github.com/repos/acme/site/git/trees/parent:src/assets",
    );
    expect(calls[9]?.url).toBe("https://api.github.com/repos/acme/site/git/trees/moved:src/assets");
  });

  // Hosts report a deployment as either kind, and a skipped run says nothing.
  it("reads the branch head's commit statuses and check runs", async () => {
    stubFetch([
      githubHeads("abc", "main", "chore(cms): build preview"),
      {
        body: { statuses: [] },
        headers: { link: '<https://api.github.com/status?page=2>; rel="next"' },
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
      {
        body: {
          statuses: [{ context: "netlify/site", state: "error", target_url: "https://log" }],
        },
      },
    ]);

    expect(await storage().getDeployment("preview")).toEqual({
      state: "failure",
      url: "https://log/",
      revision: "abc",
    });
    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/commits/abc/status?per_page=100",
    );
    expect(calls[3]?.url).toBe(
      "https://api.github.com/repos/acme/site/commits/abc/status?per_page=100&page=2",
    );
  });

  // Drafts are skipped, so a build needs a commit without the marker on top.
  it("starts a build with an empty commit on a skipped draft", async () => {
    stubFetch([
      githubHeads("head", "main", "chore(cms): update posts/a [skip ci]"),
      { body: { sha: "build" } },
      { body: {} },
    ]);

    await storage().buildBranch();

    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({
      message: "chore(cms): build preview",
      tree: "head",
      parents: ["head"],
    });
    expect(calls[2]).toMatchObject({ method: "PATCH", body: '{"sha":"build"}' });
  });

  it("adds no build commit on a head that builds already", async () => {
    stubFetch([githubHeads("head", "main", "chore(cms): build preview")]);

    await storage().buildBranch();

    expect(calls).toHaveLength(1);
  });

  // Without the assistant every commit records an editor's change, so publishing asks to open none.
  it("flags the changes of a draft that records them as the editor's", async () => {
    const message = commitMessage("Update", {
      assistant: false,
      touched: [{ path: trackedChange.filename }],
    });
    const comparison = (total_commits: number, ...messages: string[]) => ({
      body: {
        ...draftComparison.body,
        total_commits,
        commits: messages.map((message) => ({ sha: "a", commit: { message, author: null } })),
      },
    });

    stubFetch([githubHeads("head"), comparison(2, message, "chore(cms): build preview")]);

    await expect(storage().getChanges()).resolves.toMatchObject({
      changes: [{ path: trackedChange.filename, preReviewed: true }],
    });

    // A list short of its total may miss a commit of the assistant.
    stubFetch([githubHeads("head"), comparison(2, message)]);

    const { changes } = await storage().getChanges();

    expect(changes[0]?.preReviewed).toBeUndefined();
  });

  it("distinguishes a missing file list from an empty changeset", async () => {
    stubFetch([githubHeads("head"), { body: { behind_by: 0 } }]);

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
      body: {
        tree: Object.entries(blobs).map(([path, sha]) => ({
          mode: "100644",
          type: "blob",
          path,
          sha,
        })),
      },
    });

    stubFetch([
      githubHeads("head"),
      { body: { behind_by: 0, merge_base_commit: { sha: "base" }, files } },
      { body: { tree: [], truncated: true } },
      tree({ keep: "k", f0: "n0", f1: "n1", "folder/nested": "new" }),
      {
        body: {
          tree: [
            ...tree({ keep: "k", gone: "g", f0: "o0" }).body.tree,
            { mode: "040000", type: "tree", path: "folder", sha: "nested-tree" },
          ],
        },
      },
      tree({ nested: "old" }),
    ]);

    const draft = await storage().getChanges();

    expect(draft).toMatchObject({ branch: "cms/alice", revision: "head", behind: false });
    expect(draft.changes).toEqual([
      { path: "f0", kind: "modified" },
      { path: "f1", kind: "added" },
      { path: "folder/nested", kind: "modified" },
      { path: "gone", kind: "deleted" },
    ]);
    expect(calls[2]?.url).toBe("https://api.github.com/repos/acme/site/git/trees/base?recursive=1");
    expect(calls[5]?.url).toBe("https://api.github.com/repos/acme/site/git/trees/nested-tree");
    expect(calls.map((call) => call.method)).toEqual(["POST", ...Array(5).fill("GET")]);
  });

  // A collection inside another's directory is read from that directory's listing.
  it("lists a subtree two collections read from once", async () => {
    const nested = { ...client.collections.posts!, name: "all", loaderBase: "src/content" };

    stubFetch([
      githubHeads(null),
      { body: { tree: [{ type: "blob", mode: "100644", path: "blog/a.md", sha: "a" }] } },
    ]);

    const github = new GitHubStorage(
      { owner: "acme", repo: "site", branch: "main", builds: "on-demand", deploymentChecks: [] },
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

  it("reads many entries in one query", async () => {
    stubFetch([
      githubHeads(null),
      {
        body: {
          data: {
            repository: {
              f0: { oid: "a", text: "---\ntitle: A\n---\n", byteSize: 17 },
              f1: { text: null },
            },
          },
        },
      },
      {
        body: { type: "file", sha: "b", content: btoa("---\ntitle: B\n---\n"), encoding: "base64" },
      },
    ]);

    const meta = (id: string) => ({
      id,
      collection: "posts",
      format: "md" as const,
      path: `src/content/blog/${id}.md`,
    });
    const entries = await storage().readEntries([meta("a"), meta("b")]);

    expect(entries.map((entry) => entry?.data)).toEqual([{ title: "A" }, { title: "B" }]);
    expect(calls[1]?.url).toBe("https://api.github.com/graphql");
    expect(JSON.parse(calls[1]?.body ?? "").variables).toMatchObject({
      f0: "main:src/content/blog/a.md",
      f1: "main:src/content/blog/b.md",
    });
    // What the query leaves out is read on its own.
    expect(calls[2]?.url).toContain("contents/src/content/blog/b.md");
  });

  it("names no version for a symlink, whose blob holds its target's path", async () => {
    stubFetch([
      githubHeads(null),
      { body: { tree: [{ type: "blob", path: "a.png", mode: "120000", sha: "l", size: 2000 }] } },
    ]);

    await expect(storage().listMedia()).resolves.toEqual([{ path: "a.png", size: 2000 }]);
  });

  it("lists a file that may be an LFS pointer without its size", async () => {
    stubFetch([
      githubHeads(null),
      { body: { tree: [{ type: "blob", path: "b.png", mode: "100644", sha: "p", size: 130 }] } },
    ]);

    await expect(storage().listMedia()).resolves.toStrictEqual([
      { path: "b.png", size: undefined, version: "p" },
    ]);
    expect(calls).toHaveLength(2);
  });

  it("reads media its URL names by blob, without resolving a ref", async () => {
    stubFetch([{ body: "png" }]);

    const sha = "a".repeat(40);
    const content = await storage().readMedia("a.png", undefined, sha);

    expect(content).toMatchObject({ version: sha });
    expect(calls.map(({ url }) => url)).toEqual([
      `https://api.github.com/repos/acme/site/git/blobs/${sha}`,
    ]);
    await expect(storage().readMedia("../a.png", undefined, sha)).rejects.toThrow();
  });

  it("publishes a skipped draft as it is, building only when held for checks", async () => {
    const read = [
      githubHeads("head", "main", "chore(cms): update posts/a [skip ci]"),
      draftComparison,
    ];
    const pull = { number: 7, head: { ref: "cms/alice", repo: { id: 1 } } };
    const pulls = { body: [{ ...pull, base: { ref: "main", repo: { id: 1 } } }] };

    stubFetch(read);
    const { digest } = await storage().getChanges();

    calls.length = 0;
    stubFetch([...read, pulls, { body: {} }, githubHeads("head"), { body: {} }]);
    await storage().publish(digest);

    expect(calls.map(({ url }) => url)).not.toContain(
      "https://api.github.com/repos/acme/site/git/commits",
    );

    calls.length = 0;
    stubFetch([
      ...read,
      pulls,
      { status: 405, body: { message: 'Required status check "build" is expected.' } },
      { body: { mergeable_state: "blocked" } },
      { body: { statuses: [] } },
      { body: { check_runs: [] } },
      { body: { sha: "build" } },
      { body: {} },
      pulls,
      { body: {} },
      githubHeads("build"),
      { body: {} },
    ]);
    await storage().publish(digest);

    const merges = calls.filter(({ url }) => url.endsWith("/merge"));

    expect(merges.map(({ body }) => JSON.parse(body ?? "").sha)).toEqual(["head", "build"]);
  });

  it("reports a skipped draft as idle, with the state of its last build", async () => {
    const skipped = "chore(cms): update posts/a [skip ci]";
    const draft = (...messages: string[]) => [
      githubHeads("head", "main", skipped),
      {
        body: {
          ...draftComparison.body,
          total_commits: messages.length,
          commits: messages.map((message, index) => ({
            sha: `c${index}`,
            commit: { message, author: { date: "2026-01-01T00:00:00Z" } },
          })),
        },
      },
    ];

    stubFetch(draft(skipped));
    await expect(storage().getDeployment("preview")).resolves.toEqual({
      state: "idle",
      revision: "head",
    });
    expect(calls).toHaveLength(2);

    calls.length = 0;
    stubFetch([
      ...draft("chore(cms): build preview", "chore(cms): build preview", skipped),
      { body: { statuses: [{ context: "netlify/site", state: "success", target_url: null }] } },
      { body: { check_runs: [] } },
    ]);
    await expect(storage().getDeployment("preview")).resolves.toEqual({
      state: "idle",
      revision: "head",
      earlier: "success",
    });
    expect(calls[2]?.url).toContain("/commits/c1/status");

    // A build can be started all the same.
    stubFetch([...draft("chore(cms): build preview", skipped), { status: 403 }]);
    await expect(storage().getDeployment("preview")).resolves.toEqual({
      state: "idle",
      revision: "head",
    });
  });

  it("takes a draft for published only by a merge of its own branch", async () => {
    const [head, base] = ["3".repeat(40), "4".repeat(40)];
    const merged = { body: [{ merged_at: "2026-01-01T00:00:00Z", head: { sha: head } }] };

    vi.spyOn(console, "warn").mockReturnValue();
    stubFetch([
      githubHeads(head, base),
      { body: { ...draftComparison.body, behind_by: 1 } },
      merged,
      // The merged branch is kept by a rule.
      { status: 403 },
    ]);
    await expect(storage().getChanges()).resolves.toMatchObject({ changes: [] });

    // Another editor's branch at the same commit, which nothing merged.
    stubFetch([githubHeads(head, base), { body: [] }]);
    await expect(storage({ ...options, login: "bob" }).getChanges()).resolves.toMatchObject({
      changes: [{ path: trackedChange.filename }],
    });
  });

  it("lists a commit's tree once across requests", async () => {
    const sha = "1".repeat(40);

    stubFetch([
      githubHeads(null, sha),
      { body: { tree: [{ type: "blob", path: "a.md", mode: "100644", sha: "a" }] } },
    ]);
    const listed = await storage().listEntries("posts");

    calls.length = 0;
    stubFetch([githubHeads(null, sha)]);

    await expect(storage().listEntries("posts")).resolves.toEqual(listed);
    expect(calls).toHaveLength(1);
  });

  it("looks the branches up again after a failure", async () => {
    stubFetch([{ status: 401 }, githubHeads("head")]);
    const backend = storage();

    await expect(backend.pinned()).rejects.toMatchObject({ status: 401 });
    await expect(backend.pinned()).resolves.toBe("head");
  });

  it("reads at the commit a listing named without looking up a branch", async () => {
    const revision = "2".repeat(40);

    stubFetch([{ body: { tree: [{ type: "blob", path: "a.md", mode: "100644", sha: "a" }] } }]);

    await githubStorage({ ...options, revision }).listEntries("posts");

    expect(calls.map(({ url }) => url)).toEqual([
      `https://api.github.com/repos/acme/site/git/trees/${revision}:src/content/blog?recursive=1`,
    ]);
  });

  // What `git hash-object` answers.
  it("names a text blob as git does using its UTF-8 byte length", () => {
    expect(blobSha("Käse 🧀\n")).toBe("8c1f82d49e69a81898689d9c853849e9453c51e7");
  });

  it("publishes only the reviewed draft as one squashed commit and deletes the branch", async () => {
    stubFetch([githubHeads("head"), draftComparison]);

    const { digest } = await storage().getChanges();
    calls.length = 0;
    stubFetch([githubHeads("newer"), draftComparison]);

    await expect(storage().publish(digest)).rejects.toMatchObject({ code: "staleChangeset" });
    expect(calls.map((call) => call.method)).not.toContain("PUT");

    calls.length = 0;
    // The repository may have deleted the merged branch itself.
    stubFetch([
      githubHeads("head"),
      draftComparison,
      { body: [] },
      { body: { number: 7 } },
      { body: {} },
      ...githubDeletion("Reference does not exist"),
      githubHeads(null),
    ]);

    await storage().publish(digest);

    expect(calls[1]?.url).toBe(
      "https://api.github.com/repos/acme/site/compare/main...head?per_page=100",
    );
    expect(calls.map(({ method }) => method)).toEqual([
      "POST",
      "GET",
      "GET",
      "POST",
      "PUT",
      "POST",
      "POST",
      "POST",
    ]);
    expect(JSON.parse(calls[3]?.body ?? "")).toMatchObject({ head: "cms/alice", base: "main" });
    expect(calls[4]?.url).toBe("https://api.github.com/repos/acme/site/pulls/7/merge");
    expect(JSON.parse(calls[4]?.body ?? "")).toMatchObject({
      merge_method: "squash",
      commit_title: "chore(cms): publish changes (#7)",
      commit_message: "Published with Astronaut CMS.",
      sha: "head",
    });
    expect(JSON.parse(calls[6]?.body ?? "").variables.input).toEqual(draftDeletion);
  });

  // A branch whose deletion failed after its publication holds nothing new.
  it("removes a draft branch that was published already, or offers to update one that a rule keeps", async () => {
    const published = [
      githubHeads("head"),
      { body: { ...draftComparison.body, behind_by: 1 } },
      { body: [{ merged_at: "2026-01-01T00:00:00Z", head: { sha: "head" } }] },
    ];

    stubFetch([...published, ...githubDeletion()]);
    await expect(storage().getChanges()).resolves.toMatchObject({ changes: [], behind: false });
    expect(JSON.parse(calls.at(-1)?.body ?? "").variables.input).toEqual(draftDeletion);

    stubFetch([
      ...published,
      ...githubDeletion("Cannot delete this protected ref."),
      githubHeads("head"),
    ]);
    await expect(storage().getChanges()).resolves.toMatchObject({ changes: [], behind: true });
  });

  it("asks once whether a draft was published while no branch moves", async () => {
    const heads = githubHeads("1".repeat(40), "2".repeat(40));

    stubFetch([heads, { body: { ...draftComparison.body, behind_by: 1 } }, { body: [] }, heads]);
    await storage().getChanges();
    await expect(storage().getChanges()).resolves.toMatchObject({ behind: true });
    expect(calls).toHaveLength(4);
  });

  it("keeps a draft branch without changes and offers to update it", async () => {
    stubFetch([
      githubHeads("head"),
      { body: { ...draftComparison.body, behind_by: 1, files: [] } },
      { body: [] },
    ]);

    await expect(storage().getChanges()).resolves.toMatchObject({ changes: [], behind: true });
    expect(calls.at(-1)?.method).toBe("GET");
  });

  it("keeps a review across repeated build commits", async () => {
    stubFetch([githubHeads("head"), draftComparison]);
    const { digest } = await storage().getChanges();

    stubFetch([
      githubHeads("build2", "main", "chore(cms): build preview", "head"),
      draftComparison,
    ]);

    await expect(storage().getChanges()).resolves.toMatchObject({ digest });
  });

  it("keeps a review across a build commit and waits while required checks run", async () => {
    stubFetch([githubHeads("head"), draftComparison]);
    const { digest } = await storage().getChanges();
    const ref = (name: string) => ({ ref: name, repo: { id: 1 } });
    calls.length = 0;
    stubFetch([
      githubHeads("build", "main", "chore(cms): build preview", "head"),
      draftComparison,
      { body: [{ number: 7, head: ref("cms/alice"), base: ref("main") }] },
      { status: 405, body: { message: 'Required status check "build" is expected.' } },
      { body: { mergeable_state: "blocked" } },
      { body: { statuses: [{ context: "build", state: "pending", target_url: null }] } },
      { body: { check_runs: [] } },
    ]);

    await expect(storage().publish(digest)).rejects.toMatchObject({ code: "pending" });
    expect(JSON.parse(calls[3]?.body ?? "")).toMatchObject({ sha: "build" });
    expect(calls).toHaveLength(7);
  });
});

describe("GitHub with Git LFS", () => {
  const storage = () =>
    new GitHubStorage(
      { owner: "acme", repo: "site", branch: "main", builds: "on-demand", deploymentChecks: [] },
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
      githubHeads(null),
      {
        body: { type: "file", sha: "g", content: btoa("*.png filter=lfs\n"), encoding: "base64" },
      },
      batch({ upload: { href: "https://storage.example/put" } }),
      { body: {} },
      githubObjects(null),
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
    // Text goes inline with the tree, without a blob of its own.
    expect(JSON.parse(calls[5]?.body ?? "")).toMatchObject({ tree: [{ content: pointer }] });
    expect(JSON.parse(calls[6]?.body ?? "")).toMatchObject({
      message: expect.stringMatching(/^chore\(cms\): upload \S+ \[skip ci\]\n\n/),
    });
  });

  it("refuses to move a file onto or off a tracked path", async () => {
    stubFetch([
      githubHeads(null),
      {
        body: {
          type: "file",
          sha: "g",
          content: btoa("src/assets/lfs/* filter=lfs\n"),
          encoding: "base64",
        },
      },
    ]);

    await expect(storage().renameMedia("a.png", "lfs/a.png")).rejects.toThrow(
      "cannot be moved to that folder or type",
    );
  });

  it("downloads a tracked file from its object rather than its pointer", async () => {
    stubFetch([
      githubHeads(null),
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
  const storage = gitlabStorage;

  it("encodes the project path as one segment", async () => {
    stubFetch([gitlabHeads(null), { body: [] }]);

    await storage().listEntries("posts");

    expect(calls[1]?.url).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsite/repository/tree?path=src%2Fcontent%2Fblog&ref=main&recursive=true&pagination=none",
    );
  });

  // GitLab pages a tree by default, which would cost a request for every hundred files.
  it("lists a recursive tree whole in one request", async () => {
    stubFetch([
      gitlabHeads(null),
      { body: [{ type: "blob", mode: "100644", path: "src/content/blog/a.md", id: "a" }] },
    ]);

    const entries = await storage().listEntries("posts");

    expect(calls[1]?.url).toContain("recursive=true&pagination=none");
    expect(entries.map((entry) => entry.id)).toEqual(["a"]);
    expect(calls).toHaveLength(2);
  });

  // GitLab answers 404 for a path that does not exist, as a new collection's directory.
  it("lists a missing directory as empty", async () => {
    stubFetch([gitlabHeads(null), { status: 404, body: { message: "404 Tree Not Found" } }]);

    await expect(storage().listEntries("posts")).resolves.toEqual([]);
  });

  it("compares immutable trees when the provider cannot produce a complete diff", async () => {
    stubFetch([
      gitlabHeads("late", "early"),
      { body: [] },
      { body: { id: "early" } },
      { body: { compare_timeout: true, diffs: [] } },
      { body: [{ path: "same", id: "before", type: "blob", mode: "100644" }] },
      { body: [{ path: "same", id: "after", type: "blob", mode: "100644" }] },
    ]);

    await expect(storage().getChanges()).resolves.toMatchObject({
      changes: [{ path: "same", kind: "modified" }],
      behind: false,
    });
    expect(calls[4]?.url).toContain("ref=early");
    expect(calls[5]?.url).toContain("ref=late");
  });

  // The diff list stops silently at a limit, so a long one is replaced by the tree comparison.
  it("reviews the complete tree when the diff list may be capped", async () => {
    const reported = Array.from({ length: 100 }, (_, index) => ({
      new_path: `f${index}`,
      new_file: true,
    }));
    const blobs = Array.from({ length: 101 }, (_, index) => ({
      path: `f${index}`,
      id: "a",
      type: "blob",
      mode: "100644",
    }));

    stubFetch([
      gitlabHeads("large", "small"),
      { body: [] },
      { body: { id: "small" } },
      { body: { diffs: reported } },
      { body: [] },
      { body: blobs },
    ]);

    const { changes } = await storage().getChanges();

    expect(changes).toHaveLength(101);
  });

  // A refused commit is explained from the draft as it stands now, not as it was first read.
  it("accepts a create of the bytes already there, and refuses other ones", async () => {
    const attempt = (existing: string) => {
      stubFetch([
        gitlabHeads("head"),
        { status: 404, body: {} },
        { status: 400, body: { message: "A file with this name already exists" } },
        gitlabHeads("newer"),
        gitlabFiles({ "src/assets/a.png": "c" }),
        gitlabHeads("newer"),
        { body: existing },
      ]);

      return createStored(storage());
    };

    await expect(attempt("png")).resolves.toBeUndefined();
    await expect(attempt("gif")).rejects.toMatchObject({ code: "occupied" });
    expect(calls.at(-1)?.url).toContain("ref=newer");
  });

  const path = "src/content/blog/a.md";
  const reviewedAddition = [
    gitlabHeads("head", "base"),
    { body: [] },
    { body: { id: "base" } },
    { body: { diffs: [{ new_path: path, new_file: true }] } },
  ];

  it("waits for the merge request SHA and publishes only the reviewed revision", async () => {
    const digest = changesetDigest([{ path, kind: "added" }], "[]", "base");
    stubFetch([
      ...reviewedAddition,
      { body: [] },
      { body: { iid: 42, sha: null, detailed_merge_status: "checking" } },
      { body: { iid: 42, sha: "head", detailed_merge_status: "mergeable" } },
      { body: {} },
    ]);

    await storage().publish(digest);

    expect(JSON.parse(calls[5]?.body ?? "")).toMatchObject({
      source_branch: "cms/alice",
      target_branch: "main",
    });
    expect(calls[6]?.method).toBe("GET");
    expect(JSON.parse(calls[7]?.body ?? "")).toMatchObject({
      sha: "head",
      squash: true,
      should_remove_source_branch: true,
    });
  });

  it("discards one change by committing the published bytes back", async () => {
    const other = "src/content/blog/b.md";
    const digest = changesetDigest(
      [
        { path, kind: "modified" },
        { path: other, kind: "added" },
      ],
      "[]",
      "base",
    );

    stubFetch([
      gitlabHeads("head", "base"),
      { body: [] },
      { body: { id: "base" } },
      { body: { diffs: [{ new_path: path }, { new_path: other, new_file: true }] } },
      { body: "published", headers: { "x-gitlab-size": "11" } },
      { headers: { "x-gitlab-last-commit-id": "c" } },
      { body: { id: "next" } },
    ]);

    await storage().discard(digest, path);

    expect(JSON.parse(calls.at(-1)?.body ?? "").actions).toMatchObject([
      { action: "update", file_path: path, last_commit_id: "c", content: btoa('"published"') },
    ]);
  });

  // A read without a version must not stand in where an entry is written.
  it("reads a batched entry again for its version", async () => {
    const text = "---\ntitle: A\n---\n";
    const blobs = { nodes: [{ path, size: String(text.length), rawTextBlob: text }] };

    stubFetch([
      gitlabHeads(null),
      { body: { data: { project: { repository: { blobs } } } } },
      { body: { data: { project: { repository: { blobs, c0: { sha: "c" } } } } } },
    ]);

    const gitlab = storage();
    const meta = { id: "a", collection: "posts", format: "md" as const, path };
    const [batched] = await gitlab.readEntries([meta]);
    const [written] = await gitlab.readEntries([meta], true);

    expect([batched?.version, written?.version]).toEqual([undefined, "c"]);
    expect(calls).toHaveLength(3);
  });

  // Referrers are read with their versions in batches, which keeps a rename within a Worker's 50 subrequests.
  it("scans for and renames an image referenced by 50 entries in 3 and 7 requests", async () => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/content/blog/r${index}.md`);
    const text = "![a](../../assets/a.png)\n";
    let commit: { actions: Array<{ last_commit_id?: string }> } | undefined;

    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const { pathname } = new URL(input);

      calls.push({ url: String(input), method: init?.method ?? "GET", headers: {} });

      if (pathname.endsWith("/api/graphql")) {
        const { variables } = await new Response(init?.body).json();

        if ("draft" in variables) return Response.json(gitlabHeads("head").body);

        const asked: string[] = variables.paths;
        const nodes = asked.map((file) => ({ path: file, size: text.length, rawTextBlob: text }));
        // Only for the paths a commit is asked of, as GitLab answers no field a query leaves out.
        const commits = asked.flatMap((_, index) =>
          `p${index}` in variables ? [[`c${index}`, { sha: "c" }]] : [],
        );
        const repository = { ...Object.fromEntries(commits), blobs: { nodes } };

        return Response.json({ data: { project: { repository } } });
      }

      if (pathname.endsWith("/repository/tree")) {
        return Response.json(
          paths.map((file) => ({ type: "blob", mode: "100644", path: file, id: file })),
        );
      }

      if (pathname.endsWith("/repository/commits")) {
        commit = await new Response(init?.body).json();

        return Response.json({ id: "next" });
      }

      return Response.json({}, { status: 404 });
    });

    // Each request has a backend of its own, as the server creates one per request.
    const request: CmsCall = (op, input) => {
      const gitlab = storage();

      return dispatch(context({ storage: gitlab, media: () => gitlab }), op, input);
    };
    const scan = await referrersOf(scanContext(request), { library: "repo", path: "a.png" });
    const scanned = calls.splice(0).length;

    await request("renameMedia", { library: "repo", from: "a.png", to: "b.png", ...scan });

    expect([scanned, calls.length]).toEqual([3, 7]);
    expect(commit?.actions.filter((action) => action.last_commit_id === "c")).toHaveLength(50);
  });

  // GitLab answers a batch of more than 20 MB of text with no blobs and an error.
  it("halves a refused batch, reading only a file too large alone on its own", async () => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/content/blog/r${index}.md`);
    let queries = 0;
    let single = 0;

    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const { pathname } = new URL(input);

      if (pathname.endsWith("/api/graphql")) {
        const { variables } = await new Response(init?.body).json();

        if ("draft" in variables) return Response.json(gitlabHeads(null).body);

        const asked: string[] = variables.paths;
        const nodes = asked.map((file) => ({ path: file, size: 4, rawTextBlob: "text" }));

        queries++;

        return Response.json(
          asked.includes(paths[0]!)
            ? {
                data: { project: { repository: { blobs: null } } },
                errors: [{ message: "Query exceeds max size" }],
              }
            : { data: { project: { repository: { blobs: { nodes } } } } },
        );
      }

      single++;

      return Response.json({ content: btoa("huge"), last_commit_id: "c" });
    });

    await expect(storage().readTexts(paths)).resolves.toEqual(["huge", ...Array(49).fill("text")]);
    expect([queries, single]).toEqual([13, 1]);
  });

  it("discards the draft unless a save moved its branch past the reviewed commit", async () => {
    const digest = changesetDigest([{ path, kind: "added" }], "[]", "main");
    const draft = [
      gitlabHeads("head"),
      { body: [] },
      { body: { id: "main" } },
      { body: { diffs: [{ new_path: path, new_file: true }] } },
      { body: [{ iid: 3 }] },
    ];

    // The date GitLab compares is no help within its second.
    stubFetch([...draft, gitlabHeads("newer")]);
    await expect(storage().discard(digest)).rejects.toMatchObject({ code: "staleChangeset" });

    stubFetch([...draft, gitlabHeads("head"), { status: 412, body: { message: "Failed" } }]);
    await expect(storage().discard(digest)).rejects.toMatchObject({ code: "staleChangeset" });
    // The merge request stays with the branch.
    expect(calls.at(-1)).toMatchObject({
      method: "DELETE",
      headers: { "if-unmodified-since": "Thu, 01 Jan 2026 00:00:00 GMT" },
    });

    // The draft is gone by then, whatever becomes of the request.
    for (const closed of [{}, { status: 400, body: { message: "Failed" } }]) {
      stubFetch([...draft, gitlabHeads("head"), {}, closed]);
      await expect(storage().discard(digest)).resolves.toBeUndefined();
      expect(calls.at(-1)).toMatchObject({ method: "PUT", body: '{"state_event":"close"}' });
    }
  });

  // GitLab merges two branches only through a merge request, whose rebase brings the draft up to date.
  it("updates the draft by rebasing its merge request", async () => {
    stubFetch([
      gitlabHeads("head", "newer"),
      { body: [] },
      { body: { id: "base" } },
      { body: { diffs: [{ new_path: path }] } },
      { body: [] },
      { body: [] },
      { body: { iid: 3 } },
      { body: {} },
      { body: { iid: 3, sha: "head", rebase_in_progress: false, diverged_commits_count: 1 } },
    ]);

    await expect(storage().update()).rejects.toBeInstanceOf(MergeConflictError);
    expect(calls[7]).toMatchObject({
      method: "PUT",
      url: "https://gitlab.com/api/v4/projects/group%2Fsite/merge_requests/3/rebase",
    });
  });

  // The tree API reports no sizes, so a listing goes without them rather than read each file.
  it("lists media in one request", async () => {
    const paths = Array.from({ length: 250 }, (_, index) => `${index}.png`);
    const tree = paths.map((path) => ({
      type: "blob",
      mode: "100644",
      path: `src/assets/${path}`,
      id: `id-${path}`,
    }));

    stubFetch([gitlabHeads(null), { body: tree }]);

    await expect(storage().listMedia()).resolves.toHaveLength(250);
    expect(calls).toHaveLength(2);
  });

  // One batched lookup of the paths asked about, never the paged tree walk.
  it("checks media existence without listing the library", async () => {
    stubFetch([
      gitlabHeads(null),
      {
        body: {
          data: {
            project: {
              repository: {
                blobs: { nodes: [{ path: "src/assets/logo.png", size: "130" }] },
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

  // Relayed like GitHub's proxied download: the range is forwarded, and a 206
  // is passed through as it came.
  it("streams a media range with the range forwarded", async () => {
    stubFetch([gitlabHeads(null), { status: 206, headers: { "content-range": "bytes 0-1/10" } }]);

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
      gitlabHeads(null, "abc", "Publish"),
      {
        body: [
          { name: "deploy", status: "running", target_url: null },
          { name: "approve", status: "manual", target_url: null },
        ],
      },
    ]);

    expect(await storage().getDeployment("production")).toEqual({
      state: "pending",
      revision: "abc",
    });
    expect(calls[0]?.url).toBe("https://gitlab.com/api/graphql");
    expect(calls[1]?.url).toBe(
      "https://gitlab.com/api/v4/projects/group%2Fsite/repository/commits/abc/statuses?ref=main&per_page=100",
    );

    stubFetch([gitlabHeads(null)]);

    expect(await storage().getDeployment("preview")).toBeNull();
  });

  // A rebase gives the last build another id, which no host reports on, however recent the build was.
  it("offers no earlier preview once a rebase renamed its commit", async () => {
    const now = Date.now();
    const commit = {
      id: "rebased",
      message: "chore(cms): build preview",
      authored_date: new Date(now - 60_000).toISOString(),
      committed_date: new Date(now).toISOString(),
    };

    stubFetch([
      gitlabHeads("head", "main", "chore(cms): update posts/a [skip ci]"),
      { body: { id: "base" } },
      { body: { diffs: [], commits: [commit] } },
      { body: [] },
    ]);

    await expect(storage().getDeployment("preview")).resolves.toEqual({
      state: "idle",
      revision: "head",
      earlier: "unknown",
    });
  });

  it("starts a build with an empty commit on a skipped draft", async () => {
    stubFetch([
      gitlabHeads("head", "main", "chore(cms): update posts/a [skip ci]"),
      { body: { id: "build", parent_ids: ["head"] } },
    ]);

    await storage().buildBranch();

    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({
      branch: "cms/alice",
      commit_message: "chore(cms): build preview",
      actions: [],
      allow_empty: true,
    });
  });
});

describe("GitLab first save", () => {
  const storage = () =>
    new GitLabStorage(
      {
        project: "group/site",
        branch: "main",
        instanceUrl: "https://gitlab.com",
        builds: "on-demand",
        deploymentChecks: [],
      },
      options,
      "glpat",
    );
  const commits = () => calls.filter(({ url }) => url.endsWith("/repository/commits"));
  const refused = { status: 400, body: { message: "Branch already exists" } };

  // A concurrent first save may create the draft branch between the head read and the commit.
  it("retries without start_sha when another save created the draft branch", async () => {
    stubFetch([
      gitlabHeads(null),
      refused,
      gitlabHeads("newer"),
      gitlabFiles({}),
      { body: { id: "saved" } },
    ]);

    await storage().deleteMedia("a.png");

    expect(JSON.parse(commits()[0]?.body ?? "")).toHaveProperty("start_sha", "main");
    expect(JSON.parse(commits()[1]?.body ?? "")).not.toHaveProperty("start_sha");
  });

  // A streamed file cannot be sent again from here.
  it("leaves an upload that lost that race to the browser", async () => {
    stubFetch([
      gitlabHeads(null),
      { status: 404, body: {} },
      refused,
      gitlabHeads("newer"),
      gitlabFiles({}),
    ]);

    await expect(
      storage().uploadMedia(
        "a.png",
        { body: new Blob(["png"]).stream(), size: 3, sha256: PNG_SHA256 },
        false,
      ),
    ).rejects.toMatchObject({ code: "upstream", retryAfter: 1 });
    expect(commits()).toHaveLength(1);
  });
});
