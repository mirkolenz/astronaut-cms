import { useQuery } from "@tanstack/react-query";
import { Navigate, createFileRoute } from "@tanstack/react-router";
import { entriesQuery, entryQuery, useEntry } from "@/client/queries/use-entries";
import { EditorSkeleton } from "@/client/components/editor-skeleton";
import { EntryEditor, entryKey } from "@/client/components/entry-editor";
import { RouteNotFound } from "@/client/components/route-fallbacks";
import { collectionAt, entryAt, entryPath } from "@/client/lib/collections";
import { collectionSlug } from "@/shared/url";
import { preload } from "@/client/lib/query-client";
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
  loader: ({ params: { collection, entry }, deps: { isNew } }) => {
    preload(entriesQuery(collection));

    if (!isNew) preload(entryQuery(collection, entry));
  },
  component: EntryRoute,
});

function EntryRoute() {
  const { collection, entry } = Route.useParams();
  const { new: newFormat } = Route.useSearch();
  const { data, error } = useEntry(collection, newFormat ? undefined : entry);
  const { data: listing, isLoading } = useQuery(entriesQuery(collection));

  if (!data && errorCode(error) === "notFound") {
    if (isLoading) return <EditorSkeleton />;

    // A path cut back to a folder of entries lists that folder.
    return listing?.entries.some(({ id }) => id.startsWith(`${entry}/`)) ? (
      <Navigate
        to="/collections/$collection"
        params={{ collection }}
        search={{ dir: entry }}
        replace
      />
    ) : (
      <RouteNotFound />
    );
  }

  return (
    <EntryEditor
      key={entryKey(collection, entry)}
      collection={collection}
      entryId={entry}
      newFormat={newFormat}
    />
  );
}
