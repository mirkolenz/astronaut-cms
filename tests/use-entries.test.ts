import "@tests/fixtures/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { config } from "@/client/lib/config";
import { queryClient } from "@/client/lib/query-client";
import {
  changesQuery,
  deploymentQuery,
  entriesQuery,
  entryQuery,
  fieldsQuery,
  useSaveEntry,
} from "@/client/queries/use-entries";
import type { OperationInput } from "@/server/operations";
import type { Draft, StoredEntryMeta } from "@/server/storage/types";
import { authorsCollection } from "@tests/fixtures/collections";

const server = vi.hoisted(() => ({
  second: "b1",
  asked: new Array<string[]>(),
  listing: new Array<string>(),
  isDown: false,
  revision: "first",
}));

vi.mock("@/client/lib/api", () => ({
  call: async (operation: string, { ids }: OperationInput<"getEntryFields">) => {
    if (operation === "saveEntry") return { version: "v1" };

    if (operation === "getChanges" || operation === "getDeployment")
      return { revision: server.revision, state: "success" };

    if (operation !== "getEntryFields") {
      if (server.isDown) throw new Error("Down");

      return { entries: server.listing.map((id) => ({ id })) };
    }

    server.asked.push(ids);

    return ids.map((id) => ({ id, blob: id === "b" ? server.second : "a1", title: `T${id}` }));
  },
}));

const listed = (): StoredEntryMeta[] =>
  ["a", "b"].map((id) => ({
    id,
    collection: "posts",
    path: `posts/${id}.md`,
    format: "md",
    blob: id === "b" ? server.second : "a1",
  }));

// Its page then opens at once, and keeps what was typed during the save.
// A record of a file is left to the server, which may give it an id.
it("caches a new entry as it was saved, unless it is a record of a file", async () => {
  const entry = {
    data: { title: "New" },
    body: "Text",
    format: "md",
  } as const;
  const saves: (() => Promise<unknown>)[] = [];

  config.collections.team = authorsCollection;

  function Page() {
    const post = useSaveEntry("posts", "new");
    const record = useSaveEntry("team", "new");

    saves.push(() => post.mutateAsync({ ...entry, expectedVersion: null }));
    saves.push(() => record.mutateAsync({ ...entry, format: "json", expectedVersion: "v0" }));

    return null;
  }

  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Page)),
  );
  await Promise.all(saves.map((save) => save()));

  expect(queryClient.getQueryData(entryQuery("team", "new").queryKey)).toBeUndefined();
  expect(queryClient.getQueryData(entryQuery("posts", "new").queryKey)).toMatchObject({
    ...entry,
    id: "new",
    version: "v1",
  });
});

it.each([false, true])("lists a new record once it is saved, the host down: %s", async (isDown) => {
  let save: (() => Promise<unknown>) | undefined;

  Object.assign(server, { listing: ["old"], isDown: false });
  queryClient.clear();

  config.collections.team = authorsCollection;
  await queryClient.query(entriesQuery("team"));
  Object.assign(server, { listing: ["old", "new"], isDown });

  function Page() {
    const { mutateAsync } = useSaveEntry("team", "new");

    save = () => mutateAsync({ data: {}, body: "", format: "json", expectedVersion: null });

    return null;
  }

  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Page)),
  );
  await save?.();

  const listing = queryClient.getQueryData(entriesQuery("team").queryKey);

  expect(listing?.entries.map(({ id }) => id)).toEqual(["old", "new"]);
});

it("reads an entry without a blob again once the draft moved", async () => {
  const [entry] = listed();
  const linked = [{ ...entry!, blob: undefined }];

  await queryClient.query(fieldsQuery("links", linked, "first"));
  await queryClient.query({ ...fieldsQuery("links", linked, "first"), staleTime: Infinity });
  await queryClient.query({ ...fieldsQuery("links", linked, "second"), staleTime: Infinity });

  expect(server.asked.splice(0)).toEqual([["a"], ["a"]]);
});

it("reads only the entries that changed since their fields were read", async () => {
  await queryClient.query(fieldsQuery("posts", listed()));
  server.second = "b2";
  const fields = await queryClient.query(fieldsQuery("posts", listed()));

  expect(server.asked).toEqual([["a", "b"], ["b"]]);
  expect(fields.map(({ id }) => id)).toEqual(["a", "b"]);
});

it("reads the changes again once the build is of a draft saved elsewhere", async () => {
  await queryClient.query(changesQuery);
  server.revision = "second";
  await queryClient.query(deploymentQuery("preview", "first"));

  expect(queryClient.getQueryState(changesQuery.queryKey)?.isInvalidated).toBe(true);

  await queryClient.query(changesQuery);
  await queryClient.query(deploymentQuery("preview", "second"));

  expect(queryClient.getQueryState(changesQuery.queryKey)?.isInvalidated).toBe(false);
});

it("lets a slow read of the changes go on while the build is polled", async () => {
  const { promise, resolve } = Promise.withResolvers<Draft>();
  const queryFn = vi.fn<() => Promise<Draft>>(() => promise);
  const draft: Draft = { changes: [], digest: "", revision: "first", behind: false };

  queryClient.setQueryData(changesQuery.queryKey, draft, { updatedAt: 0 });

  const changes = new QueryObserver(queryClient, { ...changesQuery, queryFn });
  const unsubscribe = changes.subscribe(() => {});

  await queryClient.query({ ...deploymentQuery("preview", "first"), staleTime: 0 });
  expect(queryFn).toHaveBeenCalledTimes(1);

  resolve(draft);
  unsubscribe();
});
