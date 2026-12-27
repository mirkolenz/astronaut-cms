import "@tests/fixtures/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Calls made in the same tick travel as one request, which is what turns a
// navigation's five queries into one function invocation. These pin what has to
// get right: everyone in the batch gets their own answer, and a batch is sent
// unchanged. The per-editor budget is charged per operation, see relay-limits.

const requests: Array<{ body: unknown; headers: Headers }> = [];

function stubFetch(reply: (ops: Array<{ op: string }>) => { status?: number; body: unknown }) {
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    const body: Array<{ op: string }> = JSON.parse(await new Response(init?.body).text());

    requests.push({ body, headers: new Headers(init?.headers) });

    const { status = 200, body: payload } = reply(body);

    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("window", { location: { origin: "https://x.test", reload: () => {} } });
  vi.stubGlobal("document", { getElementById: () => null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("batched calls", () => {
  it("sends one request and answers each caller from its own result", async () => {
    const answersByIndex = [
      null,
      { changes: [], digest: "empty", behind: false },
      [{ path: "image.png" }],
    ];
    stubFetch((ops) => ({
      body: ops.map((_, index) => ({ ok: true, data: answersByIndex[index] })),
    }));

    const { call } = await import("@/client/lib/api");
    const answers = await Promise.all([
      call("getDeployment", { target: "preview" }),
      call("getChanges", {}),
      call("listMedia", { library: "repo" }),
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual([
      { op: "getDeployment", input: { target: "preview" } },
      { op: "getChanges", input: {} },
      { op: "listMedia", input: { library: "repo" } },
    ]);
    expect(answers).toEqual(answersByIndex);
    // Nothing in this batch changes anything, so the dev server is not told to
    // treat it as a write.
    expect(requests[0]?.headers.has("x-astronaut-cms-write")).toBe(false);
  });

  it("rejects a malformed batch and one that cannot be matched to its calls", async () => {
    const { call } = await import("@/client/lib/api");
    stubFetch(() => ({ body: [{ ok: "true", data: { ok: true } }] }));
    await expect(call("publish", { digest: "x" })).rejects.toMatchObject({ name: "PlatformError" });

    stubFetch(() => ({ body: [{ ok: true, data: [] }] }));
    const replies = await Promise.allSettled([
      call("listMedia", { library: "repo" }),
      call("listMedia", { library: "s3" }),
    ]);

    expect(replies.map((reply) => reply.status)).toEqual(["rejected", "rejected"]);
  });

  it("fails only the operation that failed, and marks a batch carrying a write", async () => {
    stubFetch(() => ({
      body: [
        { ok: false, error: { code: "mergeConflict", message: "Merge conflict" } },
        { ok: true, data: { ok: true } },
      ],
    }));

    const { call } = await import("@/client/lib/api");
    const { errorCode } = await import("@/shared/errors");
    const [failed, succeeded] = await Promise.allSettled([
      call("publish", { digest: "" }),
      call("discard", { digest: "" }),
    ]);

    expect(failed.status).toBe("rejected");
    expect(errorCode(failed.status === "rejected" && failed.reason)).toBe("mergeConflict");
    expect(succeeded.status).toBe("fulfilled");
    expect(requests[0]?.headers.get("x-astronaut-cms-write")).toBe("1");
  });
});

// The wait pauses polling, and the provider's own words would name its API to the editor.
it("passes on how long a rate limit lasts", async () => {
  stubFetch(() => ({
    body: [{ ok: false, error: { code: "rateLimited", message: "API limit", retryAfter: 90 } }],
  }));

  const { call } = await import("@/client/lib/api");
  const { retryDelayOf } = await import("@/client/lib/errors");
  const error = await call("getChanges", {}).catch((reason: unknown) => reason);

  expect(retryDelayOf(error)).toBe(90_000);
  expect(error).not.toMatchObject({ message: "API limit" });
});

it("sends source and data entries unchanged in the same batch", async () => {
  stubFetch((ops) => ({ body: ops.map(() => ({ ok: true, data: { ok: true } })) }));

  const { call } = await import("@/client/lib/api");
  const body = "# A  B\n\n[Jump](#a--b)\n\n~~~js\nconst x=1\n~~~";
  const entries = [
    { data: {}, body, format: "md" },
    { data: {}, body: "", format: "json" },
  ] as const;

  await Promise.all(
    entries.map((entry, id) => call("saveEntry", { collection: "posts", id: String(id), entry })),
  );
  expect(requests).toMatchObject([{ body: entries.map((entry) => ({ input: { entry } })) }]);
});

it("sends each batched provider read as a request of its own", async () => {
  stubFetch((ops) => ({
    body: ops.map(({ op }) => ({ ok: true, data: op === "getMediaSizes" ? {} : [] })),
  }));

  const { call } = await import("@/client/lib/api");

  await Promise.all([
    call("getEntryFields", { collection: "posts", ids: ["a"] }),
    call("getEntryFields", { collection: "posts", ids: ["b"] }),
    call("getMediaSizes", { library: "repo", paths: ["a.png"] }),
  ]);
  expect(requests).toHaveLength(3);
});

it("sends a batched read again once the limit it ran into is over", async () => {
  vi.useFakeTimers();
  let limited = true;
  stubFetch(() => {
    const refused = limited;
    limited = false;

    return {
      body: [
        refused
          ? { ok: false, error: { code: "rateLimited", message: "API limit", retryAfter: 40 } }
          : { ok: true, data: [] },
      ],
    };
  });

  const { call } = await import("@/client/lib/api");
  const fields = call("getEntryFields", { collection: "posts", ids: ["a"] });

  await vi.advanceTimersByTimeAsync(39_000);
  expect(requests).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1000);
  await expect(fields).resolves.toEqual([]);
  expect(requests).toHaveLength(2);
  vi.useRealTimers();
});

// An answer without the CMS's header is the host's, such as for a worker it killed.
it("fails an unanswered batch whole, marking its write as possibly saved", async () => {
  stubFetch(() => ({ status: 503, body: {} }));

  const { call } = await import("@/client/lib/api");
  const [read, write] = await Promise.allSettled([
    call("getChanges", {}),
    call("publish", { digest: "" }),
  ]);

  expect(read).toMatchObject({ reason: { name: "PlatformError", status: 503 } });
  expect(write).toMatchObject({ reason: { name: "PlatformError", status: 503 } });
  expect(requests).toHaveLength(1);
});

it("reads a network failure as the platform's", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));

  const { call } = await import("@/client/lib/api");

  await expect(call("getChanges", {})).rejects.toMatchObject({ name: "PlatformError" });
});
