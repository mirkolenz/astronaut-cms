import { Suspense } from "react";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { ErrorBanner } from "@/client/components/error-banner";
import { ListSkeleton } from "@/client/components/list-skeleton";
import { PageKeyContext, sitePages } from "@/client/lib/site-pages";
import { errorMessage } from "@/shared/errors";

export const Route = createFileRoute("/pages/$page/$")({
  params: {
    parse: (params) => {
      if (!sitePages.has(params.page)) throw notFound();

      return params;
    },
  },
  component: SitePage,
  // A failure of the page, such as of one of its queries, in place of the page,
  // until the path changes.
  errorComponent: ({ error }) => <ErrorBanner>{errorMessage(error, "The page failed.")}</ErrorBanner>,
});

/** A page of the site's `sidebar`, any path below it being the page's own to interpret. */
function SitePage() {
  const { page, _splat = "" } = Route.useParams();
  const site = sitePages.get(page);

  if (!site) return null;

  const segments = _splat.split("/").filter(Boolean);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto print:overflow-visible">
      <PageKeyContext value={page}>
        <Suspense fallback={<ListSkeleton />}>
          <site.Page segments={segments} />
        </Suspense>
      </PageKeyContext>
    </div>
  );
}
