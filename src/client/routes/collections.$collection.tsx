import { Outlet, createFileRoute } from "@tanstack/react-router";
import { collectionAt } from "@/client/lib/collections";
import { collectionSlug } from "@/shared/url";

export const Route = createFileRoute("/collections/$collection")({
  params: {
    parse: ({ collection }) => ({ collection: collectionAt(collection) }),
    stringify: ({ collection }) => ({ collection: collectionSlug(collection) }),
  },
  component: CollectionLayout,
});

function CollectionLayout() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Outlet />
    </div>
  );
}
