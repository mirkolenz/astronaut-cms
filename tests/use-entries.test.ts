import "@tests/fixtures/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { config } from "@/client/lib/config";
import { queryClient } from "@/client/lib/query-client";
import { entriesQuery, entryQuery, fieldsQuery, useSaveEntry } from "@/client/queries/use-entries";
import type { OperationInput } from "@/server/operations";
import type { StoredEntryMeta } from "@/server/storage/types";
import { authorsCollection } from "@tests/fixtures/collections";

const server = vi.hoisted(() => ({
  second: "b1",
  asked: new Array<string[]>(),
  listing: new Array<string>(),
  isDown: false,
}));

vi.mock("@/client/lib/api", () => ({
  call: async (operation: string, { ids }: OperationInput<"getEntryFields">) => {
    if (operation === "saveEntry") return { version: "v1" };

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
  const entry = { data: { title: "New" }, body: "Text", format: "md" } as const;
  const saves: (() => Promise<unknown>)[] = [];

  config.collections.team = authorsCollection;

  function Page() {
    const post = useSaveEntry("posts", "new");
    const record = useSaveEntry("team", "new");

    saves.push(() => post.mutateAsync(entry));
    saves.push(() => record.mutateAsync({ ...entry, format: "json" }));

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
  await queryClient.fetchQuery(entriesQuery("team"));
  Object.assign(server, { listing: ["old", "new"], isDown });

  function Page() {
    const { mutateAsync } = useSaveEntry("team", "new");

    save = () => mutateAsync({ data: {}, body: "", format: "json", createOnly: true });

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

  await queryClient.fetchQuery(fieldsQuery("links", linked, "first"));
  await queryClient.fetchQuery({ ...fieldsQuery("links", linked, "first"), staleTime: Infinity });
  await queryClient.fetchQuery({ ...fieldsQuery("links", linked, "second"), staleTime: Infinity });

  expect(server.asked.splice(0)).toEqual([["a"], ["a"]]);
});

it("reads only the entries that changed since their fields were read", async () => {
  await queryClient.fetchQuery(fieldsQuery("posts", listed()));
  server.second = "b2";
  const fields = await queryClient.fetchQuery(fieldsQuery("posts", listed()));

  expect(server.asked).toEqual([["a", "b"], ["b"]]);
  expect(fields.map(({ id }) => id)).toEqual(["a", "b"]);
});
