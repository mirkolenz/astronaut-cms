import { expect, it, vi } from "vitest";
import { sha256Stream } from "@/server/digest";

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
