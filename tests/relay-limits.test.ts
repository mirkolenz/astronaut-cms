import { describe, expect, it, vi } from "vitest";
import { readJson } from "@/server/errors";
import { BodyTooLargeError, IncompleteBodyError, readBody, readStream } from "@/shared/http";
import { RateLimiter } from "@/shared/rate-limit";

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
  it("bounds requests per minute and caller", () => {
    vi.useFakeTimers();

    const limiter = new RateLimiter(2);
    const count = (caller: string) => () =>
      limiter.count(caller, (retryAfter) => new Error(`wait ${retryAfter}`));

    count("alice")();
    count("alice")();

    expect(count("alice")).toThrow("wait 60");
    expect(count("bob")).not.toThrow();

    vi.advanceTimersByTime(60_000);

    expect(count("alice")).not.toThrow();

    vi.useRealTimers();
  });
});
