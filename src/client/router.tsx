import { createRouter } from "@tanstack/react-router";
import { routeTree } from "@/client/routeTree.gen";
import { adminRoot } from "@/client/lib/routes";

const { root, trailingSlash } = adminRoot();

export const router = createRouter({
  routeTree,
  // The admin's catch-all route answers every path below its root, so a reload
  // or a shared link opens the same view.
  basepath: root,
  // Links in the form Astro matches, so a reload never lands on a redirect or a 404.
  trailingSlash: trailingSlash === "ignore" ? "preserve" : trailingSlash,
  defaultPreload: "intent",
  // Freshness is React Query's to judge, so every preload asks the loader again.
  defaultPreloadStaleTime: 0,
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
