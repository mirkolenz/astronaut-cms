import { expect, it, vi } from "vitest";
import { changesetDigest, sha256Stream } from "@/server/digest";

it("preserves the digest of a previously reviewed draft", () => {
  const digest = changesetDigest(
    [
      { path: "z.md", kind: "added" },
      { path: "ä.md", kind: "modified", version: "abc" },
    ],
    "head",
    "base",
  );

  expect(digest).toBe("9d3e2e0c779856d97d672e9da2da6e7be3beef82871a63091bf373b716931282");
});

// As `echo hello | sha256sum` names it.
it("hashes and measures a stream as it arrives", async () => {
  await expect(sha256Stream(new Blob(["hel", "lo\n"]).stream())).resolves.toEqual({
    oid: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
    size: 6,
  });
});

it("cancels the stream as soon as the measured size exceeds the limit", async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(2));
      controller.enqueue(new Uint8Array(1));
    },
    cancel,
  });

  expect((await sha256Stream(stream, 2)).size).toBe(3);
  expect(cancel).toHaveBeenCalledOnce();
});
