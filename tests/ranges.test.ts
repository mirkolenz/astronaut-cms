import { expect, it } from "vitest";
import { fetchRange } from "@/server/ranges";
import { basicAuthorization, parseByteRange } from "@/shared/http";

it("ignores an inverted range and encodes credentials as UTF-8", () => {
  expect(parseByteRange("bytes=5-2")).toBeNull();
  expect(parseByteRange("bytes=2-5")).toEqual({ start: 2, end: 5 });
  expect(basicAuthorization("user", "pä€")).toBe("Basic dXNlcjpww6Tigqw=");
});

it("rejects partial upstream bytes without a content range", async () => {
  const send = () => Promise.resolve(new Response("partial", { status: 206 }));

  await expect(fetchRange(send, { start: 0, end: 2 })).rejects.toMatchObject({ code: "upstream" });
});

it("relays a file the source no longer has as not found", async () => {
  const send = () => Promise.resolve(new Response("gone", { status: 404 }));

  await expect(fetchRange(send, null)).rejects.toMatchObject({ code: "notFound" });
});

it("passes an encoded response through whole", async () => {
  const send = () =>
    Promise.resolve(
      new Response("zipped", { headers: { "content-encoding": "gzip", "content-length": "6" } }),
    );
  const { body, partial } = await fetchRange(send, { start: 1, end: 2 });

  expect(partial).toBeUndefined();
  expect(await new Response(body).text()).toBe("zipped");
});

// A source that ignores the range sends the whole file, cut here while it streams.
it("cuts a range past whole chunks out of a source that ignored it", async () => {
  const bytes = Uint8Array.from({ length: 30 }, (_, index) => index);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < 30; offset += 10) {
        controller.enqueue(bytes.slice(offset, offset + 10));
      }

      controller.close();
    },
  });
  const send = () => Promise.resolve(new Response(body, { headers: { "content-length": "30" } }));
  const { body: sliced, partial } = await fetchRange(send, { start: 15, end: 25 });

  expect(partial?.contentRange).toBe("bytes 15-25/30");
  expect(await new Response(sliced).bytes()).toEqual(bytes.slice(15, 26));
});
