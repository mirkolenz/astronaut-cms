import { describe, expect, it } from "vitest";
import { BoundedCache, Coalesced, Queued } from "@/shared/coalesce";

// Both providers rotate the refresh token, so a second concurrent exchange of
// the same one does not just waste a call, it invalidates the first. This is the
// thing that stops that happening.

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
};

describe("coalesced calls", () => {
  it("runs one call for everyone who asks while it is in flight", async () => {
    const shared = new Coalesced<string>(60_000);
    const { promise, resolve } = deferred<string>();
    let calls = 0;

    const work = () => {
      calls++;

      return promise;
    };

    const waiting = [shared.run("k", work), shared.run("k", work), shared.run("k", work)];

    resolve("once");

    await expect(Promise.all(waiting)).resolves.toEqual(["once", "once", "once"]);
    expect(calls).toBe(1);
  });

  it("keeps the result only as long as it is worth reusing", async () => {
    const expired = new Coalesced<number>(-1);
    let calls = 0;
    const work = () => Promise.resolve(++calls);

    await expired.run("k", work);
    await expired.run("k", work);

    expect(calls).toBe(2);
  });

  it("keeps callers apart by key", async () => {
    const shared = new Coalesced<string>(60_000);

    await expect(shared.run("a", () => Promise.resolve("a"))).resolves.toBe("a");
    await expect(shared.run("b", () => Promise.resolve("b"))).resolves.toBe("b");
  });

  // A failure must not become what every later caller reads for the whole TTL.
  it("does not keep a failure", async () => {
    const shared = new Coalesced<string>(60_000);

    await expect(shared.run("k", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    await expect(shared.run("k", () => Promise.resolve("up"))).resolves.toBe("up");
  });

  it("keeps a failure only for its own window", async () => {
    const shared = new Coalesced<string>(60_000, 60_000);

    await expect(shared.run("k", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    await expect(shared.run("k", () => Promise.resolve("up"))).rejects.toThrow("down");
  });
});

// A reference scan has to see every write that landed before it was asked for.
it("runs one call per key at a time, joining a queued call but never a running one", async () => {
  const queued = new Queued<number>();
  const running = deferred<number>();
  let calls = 0;

  const first = queued.run("k", () => {
    calls++;

    return running.promise;
  });

  // Started, so a caller from now on waits for it.
  await Promise.resolve();

  const work = () => Promise.resolve(++calls);
  const later = [queued.run("k", work), queued.run("k", work)];

  expect(calls).toBe(1);

  running.resolve(1);

  await expect(first).resolves.toBe(1);
  await expect(Promise.all(later)).resolves.toEqual([2, 2]);
});

it("drops the least recently used value past its limit", () => {
  const cache = new BoundedCache<number>(2);

  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a");
  cache.set("c", 3);

  expect([cache.get("a"), cache.get("b"), cache.get("c")]).toEqual([1, undefined, 3]);
});
