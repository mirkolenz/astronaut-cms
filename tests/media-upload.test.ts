import { readFile } from "node:fs/promises";
import { join } from "pathe";
import { beforeEach, expect, it } from "vitest";
import { handle } from "@/server/handler";
import { API_UPLOAD } from "@/shared/auth";
import { project } from "@tests/fixtures/project";
import { devServer } from "@tests/fixtures/dev-branch";
import type { DevBranch } from "@/server/storage/dev-branch";
import { lfsObject } from "@tests/fixtures/lfs";

// The route relays an upload as it arrives, held to the size it declared,
// rather than gathering it in memory first.

const NAME = "astronaut-cms-upload-fixture.png";

let file: string;
let branch: DevBranch;

beforeEach(async () => {
  const rootDir = project({});

  file = join(rootDir, "src/assets", NAME);
  branch = await devServer(rootDir);
});

const put = (query: string, body: BodyInit) =>
  handle(
    new Request(`http://localhost/cms${API_UPLOAD}?library=repo&path=${NAME}${query}`, {
      method: "PUT",
      headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" },
      body,
      // @ts-expect-error undici requires this for a streaming body, the types do not list it.
      duplex: "half",
    }),
    undefined,
    branch,
  );

it("streams an upload of its declared size to the library", async () => {
  const bytes = new Uint8Array(3 * 1024 * 1024).fill(7);
  const query = `&size=${bytes.byteLength}&sha256=${lfsObject(bytes).oid}`;
  const response = await put(query, new Blob([bytes]).stream());

  expect(response.status).toBe(200);
  expect(await readFile(file)).toEqual(Buffer.from(bytes));
});

it("refuses an upload that does not declare its size", async () => {
  expect((await put("", "x")).status).toBe(400);
});
