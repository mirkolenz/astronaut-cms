import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { entriesQuery, entryQuery } from "@/client/queries/use-entries";
import { EntryEditor, EntrySkeleton, entryKey } from "@/client/components/entry-editor";
import { collectionAt, entryAt, entryPath } from "@/client/lib/collections";
import { collectionSlug } from "@/shared/url";
import { preload, queryClient } from "@/client/lib/query-client";
import { errorCode } from "@/shared/errors";
import { asEntryFormat, type EntryFormat } from "@/shared/types";

export const Route = createFileRoute("/collections_/$collection/$")({
  // The rest of the path names the entry, slashes and all, and a singleton by its language alone.
  // Apart from the collection's layout, so that the entry is read from the whole path.
  params: {
    parse: ({ collection: slug, _splat = "" }) => {
      const collection = collectionAt(slug);

      return { collection, entry: entryAt(collection, _splat) };
    },
    stringify: ({ collection, entry }) => ({
      collection: collectionSlug(collection),
      _splat: entryPath(collection, entry),
    }),
  },
  // `new` carries the format of an entry that does not exist yet.
  validateSearch: (search: Record<string, unknown>): { new?: EntryFormat } => {
    const format = typeof search.new === "string" ? asEntryFormat(search.new) : null;

    return format ? { new: format } : {};
  },
  loaderDeps: ({ search }) => ({ isNew: search.new !== undefined }),
  loader: async ({ params: { collection, entry }, deps: { isNew } }) => {
    await Promise.all([
      preload(entriesQuery(collection)),
      !isNew && preload(entryQuery(collection, entry)),
    ]);

    const { error } = queryClient.getQueryState(entryQuery(collection, entry).queryKey) ?? {};

    if (isNew || errorCode(error) !== "notFound") return;

    const listing = queryClient.getQueryData(entriesQuery(collection).queryKey);

    // A path cut back to a folder of entries lists that folder.
    if (listing?.entries.some(({ id }) => id.startsWith(`${entry}/`))) {
      throw redirect({
        to: "/collections/$collection",
        params: { collection },
        search: { dir: entry },
        replace: true,
      });
    }

    // An id the collection does not have is a page that does not exist.
    throw notFound();
  },
  pendingComponent: EntrySkeleton,
  component: EntryRoute,
});

function EntryRoute() {
  const { collection, entry } = Route.useParams();
  const { new: newFormat } = Route.useSearch();

  return (
    <EntryEditor
      key={entryKey(collection, entry)}
      collection={collection}
      entryId={entry}
      newFormat={newFormat}
    />
  );
}
