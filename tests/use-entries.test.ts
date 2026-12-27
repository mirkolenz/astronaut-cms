import { expect, it, vi } from "vitest";
import { queryClient } from "@/client/lib/query-client";
import { fieldsQuery } from "@/client/queries/use-entries";
import type { OperationInput } from "@/server/operations";
import type { StoredEntryMeta } from "@/server/storage/types";

const server = vi.hoisted(() => ({ second: "b1", asked: new Array<string[]>() }));

vi.mock("@/client/lib/api", () => ({
  call: async (_: string, { ids }: OperationInput<"getEntryFields">) => {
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
