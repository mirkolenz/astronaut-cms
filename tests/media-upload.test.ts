import { readFile, rm } from "node:fs/promises";
import { join } from "pathe";
import { afterAll, expect, it } from "vitest";
import { handle } from "@/server/handler";
import { API_UPLOAD } from "@/shared/auth";

// The route relays an upload as it arrives, held to the size it declared,
// rather than gathering it in memory first.

const NAME = "astronaut-cms-upload-fixture.png";
const FILE = join(process.cwd(), "src/assets", NAME);

const put = (query: string, body: BodyInit) =>
  handle(
    new Request(`http://localhost/cms${API_UPLOAD}?library=repo&path=${NAME}${query}`, {
      method: "PUT",
      headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" },
      body,
      // @ts-expect-error undici requires this for a streaming body, the types do not list it.
      duplex: "half",
    }),
  );

afterAll(async () => {
  await rm(FILE, { force: true });
});

it("streams an upload of its declared size to the library", async () => {
  const bytes = new Uint8Array(3 * 1024 * 1024).fill(7);
  const response = await put(`&size=${bytes.byteLength}`, new Blob([bytes]).stream());

  expect(response.status).toBe(200);
  expect(await readFile(FILE)).toEqual(Buffer.from(bytes));
});

it("refuses an upload that does not declare its size", async () => {
  expect((await put("", "x")).status).toBe(400);
});
