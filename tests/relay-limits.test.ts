import { describe, expect, it, vi } from "vitest";
import { readJson } from "@/server/errors";
import { BodyTooLargeError, IncompleteBodyError, readBody, readStream } from "@/shared/http";
import { RateLimiter, limited } from "@/shared/rate-limit";
import { releasedAfter } from "@/server/parallel";

// The injected routes spend something the caller does not own, a gateway
// credential or a bucket, on a request the caller shapes. These are the three
// places that refuse to take the caller's word for it.

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/", { method: "POST", body, headers });
}

describe("readBody", () => {
  it("returns a body within the limit", async () => {
    await expect(readBody(post("hello"), 1024)).resolves.toBe("hello");
  });

  it("refuses an oversized body, declared or not", async () => {
    await expect(readBody(post("x".repeat(100)), 10)).rejects.toBeInstanceOf(BodyTooLargeError);
    // A lying content-length is caught by the measured stream rather than the header.
    await expect(
      readBody(post("x".repeat(100), { "content-length": "5" }), 10),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  // An upload arrives as bytes and may declare no length at all, so the ceiling
  // has to hold while the stream is read rather than after it is all in memory.
  it("measures an undeclared binary body as it arrives", async () => {
    const undeclared = new Request("https://example.com/", {
      method: "PUT",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(8));
          controller.enqueue(new Uint8Array(8));
          controller.close();
        },
      }),
      // @ts-expect-error undici requires this for a streaming body, the types do not list it.
      duplex: "half",
    });

    await expect(new Response(readStream(undeclared, 10)).bytes()).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });

  // A body that ends early would otherwise commit a truncated file.
  it("refuses an upload that ends short of its size", async () => {
    await expect(new Response(readStream(post("short"), 10)).bytes()).rejects.toBeInstanceOf(
      IncompleteBodyError,
    );
  });
});

describe("readJson", () => {
  it("parses a body and calls a malformed one the caller's mistake", async () => {
    await expect(readJson(post('{"a":1}'), 1024)).resolves.toEqual({ a: 1 });
    await expect(readJson(post("{"), 1024)).rejects.toMatchObject({ code: "invalid" });
    await expect(readJson(post("[1, 2, 3]"), 4)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe("RateLimiter", () => {
  const config = { requests: 2, windowMs: 60_000, concurrency: 1 };

  it("bounds requests per window and requests in flight, per caller", () => {
    const limiter = new RateLimiter(config);
    const first = limiter.acquire("alice");

    expect(first.ok).toBe(true);
    // Alice is busy; Bob is not.
    expect(limiter.acquire("alice")).toMatchObject({ ok: false, reason: "concurrency" });
    expect(limiter.acquire("bob").ok).toBe(true);

    if (first.ok) first.release();

    const second = limiter.acquire("alice");

    expect(second.ok).toBe(true);

    if (second.ok) second.release();

    // Two started in this window is all alice gets, idle or not.
    expect(limiter.acquire("alice")).toMatchObject({ ok: false, reason: "rate" });
  });

  it("keeps a request in flight past its rate window until it is released", () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const limiter = new RateLimiter(config);

    try {
      const first = limiter.acquire("alice");

      expect(first.ok).toBe(true);

      now = config.windowMs + 1;
      expect(limiter.acquire("alice")).toMatchObject({ ok: false, reason: "concurrency" });

      if (first.ok) first.release();

      now += config.windowMs + 1;
      expect(limiter.acquire("alice").ok).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  // A batch occupies one slot but must not count as one operation, or batching
  // would be a way around the budget rather than a way to spend fewer invocations.
  it("charges a batch by what it carries", () => {
    const limiter = new RateLimiter({ requests: 10, windowMs: 60_000, concurrency: 4 });

    expect(limiter.acquire("alice", 6).ok).toBe(true);
    expect(limiter.acquire("alice", 6).ok).toBe(false);
    expect(limiter.acquire("alice", 4).ok).toBe(true);
  });
});

describe("releasedAfter", () => {
  it("holds the slot until the body ends or is cancelled", async () => {
    const release = vi.fn();
    const ended = releasedAfter(new Response("body"), release);

    expect(release).not.toHaveBeenCalled();
    await ended.text();
    expect(release).toHaveBeenCalledOnce();

    const cancelled = releasedAfter(new Response("body"), release);

    await cancelled.body?.cancel();
    expect(release).toHaveBeenCalledTimes(2);
    expect(releasedAfter(new Response(null), release).body).toBeNull();
    expect(release).toHaveBeenCalledTimes(3);
  });
});

describe("limited", () => {
  const budget = () => new RateLimiter({ requests: 2, windowMs: 60_000, concurrency: 1 });
  const denied = () => new Error("too many");

  it("releases the slot however the work ends", async () => {
    const limiter = budget();

    await limited(limiter, "alice", denied, () => Promise.resolve("ok"));
    await limited(limiter, "alice", denied, () => Promise.reject(new Error("boom"))).catch(
      () => undefined,
    );

    // Two requests spent, but neither left a slot held.
    await expect(limited(limiter, "alice", denied, () => Promise.resolve("x"))).rejects.toThrow(
      "too many",
    );
    await expect(limited(limiter, "bob", denied, () => Promise.resolve("x"))).resolves.toBe("x");
  });

  // An expensive operation can be capped by concurrency rather than by rate:
  // one at a time per editor, whatever the interface asks for.
  it("serializes work when concurrency is one", async () => {
    const limiter = budget();
    let release = () => {};
    const first = limited(limiter, "alice", denied, () => new Promise<void>((r) => (release = r)));

    await expect(
      limited(limiter, "alice", denied, () => Promise.resolve("second")),
    ).rejects.toThrow("too many");

    release();
    await first;
  });

  // A thumbnail grid asks for every file at once, which a queue serves in turn.
  it("queues work beyond the concurrency while the queue has room", async () => {
    const limiter = new RateLimiter({ requests: 10, windowMs: 60_000, concurrency: 1, queue: 1 });
    let release = () => {};
    const first = limited(limiter, "alice", denied, () => new Promise<void>((r) => (release = r)));
    const queued = limited(limiter, "alice", denied, () => Promise.resolve("queued"));

    await expect(limited(limiter, "alice", denied, () => Promise.resolve("x"))).rejects.toThrow(
      "too many",
    );

    release();
    await first;
    await expect(queued).resolves.toBe("queued");
  });
});
