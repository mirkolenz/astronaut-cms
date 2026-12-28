import { createRouter } from "@tanstack/react-router";
import { sidebar } from "@/client/lib/sidebar";
import { routeTree } from "@/client/routeTree.gen";
import { ListSkeleton } from "@/client/components/list-skeleton";
import { RouteError, RouteNotFound } from "@/client/components/route-fallbacks";
import { adminRoot } from "@/client/lib/routes";

const { root, trailingSlash } = adminRoot();

export const router = createRouter({
  routeTree,
  // The admin's catch-all route answers every path below its root, so a reload
  // or a shared link opens the same view.
  basepath: root,
  // Links in the form Astro matches, so a reload never lands on a redirect or a 404,
  // and one form where it matches both, so every view has a single URL.
  trailingSlash: trailingSlash === "ignore" ? "always" : trailingSlash,
  defaultPreload: "intent",
  // A pointer only passing over a link preloads nothing.
  defaultPreloadDelay: 200,
  // Freshness is React Query's to judge, so every preload asks the loader again.
  defaultPreloadStaleTime: 0,
  scrollRestoration: true,
  // Only a page whose code is still on its way is waited for, its data loads inside it.
  defaultPendingMs: 100,
  defaultPendingMinMs: 0,
  defaultPendingComponent: ListSkeleton,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteNotFound,
});

/**
 * Loads the code of every page up front, the site's own included. A route whose chunk fails to
 * load later, such as offline, would reload the admin into the browser's error page.
 */
export function preloadPages(): void {
  for (const route of Object.values(router.routesById)) void router.loadRouteChunk(route);

  for (const item of sidebar) {
    // A page that failed is loaded again when it is opened.
    if (item.kind === "page") void item.load().catch(() => {});
  }
}

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }

  interface HistoryState {
    /** The title a new entry starts with, as typed when creating it. */
    title?: string;
  }
}
