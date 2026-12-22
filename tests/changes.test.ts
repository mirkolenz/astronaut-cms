import { expect, it, vi } from "vitest";
import { missingTargets, restoredReferences } from "@/client/lib/changes";
import { setConfig } from "@/client/lib/config";
import type { FileChange } from "@/shared/types";
import { client } from "@tests/fixtures/server";

// The host leaves out the text of a file this large.
vi.mock("@/client/lib/api", () => ({ call: async () => ({ before: { size: 2 ** 21 } }) }));

it("does not pass a file it cannot read off as one without references", async () => {
  setConfig(client);
  const change: FileChange = { kind: "modified", path: "src/content/blog/other.md" };

  await expect(restoredReferences(change, "digest", [])).rejects.toThrow();
});

it("misses only what no other change still provides", () => {
  setConfig(client);
  const at = (name: string) => `src/content/blog/${name}.md`;
  const edited: FileChange = { kind: "modified", path: at("other") };
  const missing = (path: string) =>
    missingTargets([edited, { kind: "renamed", path, previousPath: at("jane") }], edited);

  expect(missing(at("joan"))).toEqual([{ collection: "posts", id: "jane" }]);
  // Astro gives it the same id.
  expect(missing(at("jane/index"))).toEqual([]);
});
