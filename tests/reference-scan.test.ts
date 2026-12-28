import { expect, it, vi } from "vitest";
import type { CmsCall } from "@/server/operations";
import { assertUnreferenced, referrersOf, trashUnused } from "@/shared/reference-scan";
import { DETAIL_BATCH } from "@/shared/operations";
import { draftSource, PUBLISHED } from "@/shared/references";
import {
  backend,
  calling,
  context,
  scanContext,
  type Media,
  type Storage,
} from "@tests/fixtures/context";

vi.mock("virtual:astronaut-cms/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("virtual:astronaut-cms/server")>();
  const { s3Media } = await import("@tests/fixtures/media");

  return { ...original, client: { ...original.client, media: s3Media() } };
});

const COUNT = 2 * DETAIL_BATCH + 1;
const [FIRST, MOVED] = ["1", "2"].map((digit) => digit.repeat(40)) as [string, string];

/** `COUNT` entries, the last of which shows `used.png`, at a revision a write would move. */
function site() {
  const state = {
    revision: FIRST,
    drafts: {} as Record<string, string>,
    reads: new Array<number>(),
    writes: 0,
    trashed: new Array<string>(),
  };
  const text = (path: string) =>
    path.endsWith(`/${COUNT - 1}.md`) ? "![a](https://cdn.example.com/used.png)" : "Text";
  const storage = backend<Storage>({
    revision: async () => state.revision,
    liveRevisions: async () => ({ [PUBLISHED]: state.revision, ...state.drafts }),
    listEntries: async (collection: string) =>
      collection === "posts"
        ? Array.from({ length: COUNT }, (_, index) => ({
            collection,
            id: `${index}`,
            format: "md" as const,
            path: `src/content/blog/${index}.md`,
          }))
        : [],
    readTexts: async (paths: readonly string[]) => {
      state.reads.push(paths.length);

      return paths.map(text);
    },
    updateReferences: async () => void state.writes++,
    deleteEntry: async () => void state.writes++,
  });
  const media = backend<Media>({
    existingMedia: async (paths: readonly string[]) => new Set(paths),
    headMedia: async (paths: readonly string[]) => new Map(paths.map((path) => [path, 0])),
    deleteMedia: async (path: string) => void state.trashed.push(path),
  });
  const ctx = context({ storage, media: () => media });

  return { state, call: calling(ctx) };
}

it("scans a batch of entries per request and finds a referrer in the last", async () => {
  const { state, call } = site();
  const { referrers } = await referrersOf(scanContext(call), { library: "s3", path: "used.png" });

  expect(referrers).toEqual([{ collection: "posts", id: `${COUNT - 1}` }]);
  expect(Math.max(...state.reads)).toBe(DETAIL_BATCH);
});

it("refuses a rename whose referrers the draft has moved past", async () => {
  const { state, call } = site();
  const from = { library: "repo" as const, path: "cover.png" };
  const scan = await referrersOf(scanContext(call), from);

  state.revision = MOVED;

  await expect(
    call("renameMedia", { library: "repo", from: from.path, to: "new.png", ...scan }),
  ).rejects.toMatchObject({ code: "staleReferences" });
  expect(state.writes).toBe(0);
});

it("refuses a deletion once a source moved since its scan", async () => {
  const { state, call } = site();
  const context = scanContext(call);
  const entry = { collection: "posts", id: "1" };
  const file = { library: "s3" as const, path: "unused.png" };
  const entryRevisions = await assertUnreferenced(context, entry);
  const fileRevisions = await assertUnreferenced(context, file);
  const stale = { code: "staleReferences" };

  state.revision = MOVED;

  await expect(
    call("deleteEntry", { ...entry, expectedVersion: "v1", revisions: entryRevisions }),
  ).rejects.toMatchObject(stale);
  await expect(call("deleteMedia", { ...file, revisions: fileRevisions })).rejects.toMatchObject(
    stale,
  );

  // A draft another editor started since.
  const revisions = await assertUnreferenced(context, file);

  state.drafts[draftSource("ada")] = state.revision;

  await expect(call("deleteMedia", { ...file, revisions })).rejects.toMatchObject(stale);
  expect(state).toMatchObject({ writes: 0, trashed: [] });

  await call("deleteMedia", { ...file, revisions: await assertUnreferenced(context, file) });

  expect(state.trashed).toEqual(["unused.png"]);
});

it("never trashes a mentioned file, nor anything once content moved", async () => {
  const { state, call } = site();
  const moving: CmsCall = (op, input) => {
    if (op === "trashUnusedMedia") state.revision = MOVED;

    return call(op, input);
  };

  await expect(
    trashUnused(scanContext(moving), "s3", ["used.png", "unused.png"]),
  ).rejects.toMatchObject({
    code: "staleReferences",
  });
  expect(state.trashed).toEqual([]);

  await expect(trashUnused(scanContext(call), "s3", ["used.png", "unused.png"])).resolves.toBe(1);
  expect(state.trashed).toEqual(["unused.png"]);
});
