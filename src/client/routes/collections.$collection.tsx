import { Outlet, createFileRoute, notFound } from "@tanstack/react-router";
import config from "@/client/lib/config";

export const Route = createFileRoute("/collections/$collection")({
  // A collection the site does not define is a page that does not exist, not a failed request.
  params: {
    parse: (params) => {
      if (!Object.hasOwn(config.collections, params.collection)) throw notFound();

      return params;
    },
  },
  component: CollectionLayout,
});

function CollectionLayout() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <Outlet />
    </div>
  );
}
