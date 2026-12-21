import { useEffect } from "react";
import { Outlet, createRootRoute, useRouter } from "@tanstack/react-router";
import { AppSidebar } from "@/client/components/layout/sidebar";
import { Header } from "@/client/components/layout/header";
import { PublishBar } from "@/client/components/publish-bar";
import { Toaster } from "@/client/components/ui/toast";
import { SidebarInset, SidebarProvider } from "@/client/components/ui/sidebar";
import { PAGE_ID } from "@/client/lib/page-focus";
import { readCookie } from "@/shared/http";

// Every route renders inside its own error boundary (the router's default
// error component), so a page that fails leaves the sidebar, the header and the
// publish bar in place, and navigating away starts the next page afresh.
export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  const router = useRouter();

  // A page that took the focused element with it leaves the focus to the next one.
  useEffect(
    () =>
      router.subscribe("onRendered", ({ fromLocation }) => {
        if (fromLocation && document.activeElement === document.body)
          document.getElementById(PAGE_ID)?.focus();
      }),
    [router],
  );

  // The sidebar writes its state to this cookie on every toggle, but only server rendering reads it back,
  // and the admin renders in the browser alone.
  const sidebarOpen = readCookie(document.cookie, "sidebar_state") !== "false";

  return (
    <>
      <SidebarProvider
        defaultOpen={sidebarOpen}
        data-astronaut-cms
        className="h-svh overflow-hidden text-foreground print:h-auto print:overflow-visible print:*:data-[slot=sidebar]:hidden"
      >
        <AppSidebar />
        {/* Printing a page prints its content alone, across as many sheets as it takes. */}
        <SidebarInset className="min-w-0 overflow-hidden print:m-0! print:overflow-visible">
          <Header />
          <div
            id={PAGE_ID}
            tabIndex={-1}
            className="mx-auto flex min-h-0 w-full max-w-400 flex-1 flex-col overflow-hidden px-4 pt-4 pb-6 short:py-2 outline-none md:px-8 print:overflow-visible print:p-0"
          >
            <Outlet />
          </div>
          <PublishBar />
        </SidebarInset>
      </SidebarProvider>
      <Toaster />
    </>
  );
}
