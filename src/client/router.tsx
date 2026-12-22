import { createRouter } from "@tanstack/react-router";
import { routeTree } from "@/client/routeTree.gen";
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
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteNotFound,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }

  interface HistoryState {
    /** The title a new entry starts with, as typed when creating it. */
    title?: string;
  }
}
