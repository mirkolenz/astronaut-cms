import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RateLimiter } from "@/shared/rate-limit";

// Calls made in the same tick travel as one request, which is what turns a
// navigation's five queries into one function invocation. These pin what has to
// get right: everyone in the batch gets their own answer, and a batch is sent
// unchanged. The per-editor budget is charged per operation, see relay-limits.

const requests: Array<{ body: unknown; headers: Headers }> = [];

function stubFetch(reply: (ops: Array<{ op: string }>) => { status?: number; body: unknown }) {
  vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Array<{ op: string }>;

    requests.push({ body, headers: new Headers(init?.headers) });

    const { status = 200, body: payload } = reply(body);

    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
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
    stubFetch((ops) => ({ body: ops.map((_, index) => ({ ok: true, data: index })) }));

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
    expect(answers).toEqual([0, 1, 2]);
    // Nothing in this batch changes anything, so the dev server is not told to
    // treat it as a write.
    expect(requests[0]?.headers.has("x-astronaut-cms-write")).toBe(false);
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
    expect(errorCode((failed as PromiseRejectedResult).reason)).toBe("mergeConflict");
    expect(succeeded.status).toBe("fulfilled");
    expect(requests[0]?.headers.get("x-astronaut-cms-write")).toBe("1");
  });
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

// A batch occupies one slot but must not count as one operation, or batching
// would be a way around the budget rather than a way to spend fewer invocations.
describe("budget charged per operation", () => {
  it("counts a batch by what it carries", () => {
    const limiter = new RateLimiter({ requests: 10, windowMs: 60_000, concurrency: 4 });

    expect(limiter.acquire("alice", 6).ok).toBe(true);
    expect(limiter.acquire("alice", 6).ok).toBe(false);
    expect(limiter.acquire("alice", 4).ok).toBe(true);
  });
});
