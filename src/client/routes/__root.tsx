import { Outlet, createRootRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AppSidebar } from "@/client/components/layout/sidebar";
import { Header } from "@/client/components/layout/header";
import { PublishBar } from "@/client/components/publish-bar";
import { Toaster } from "@/client/components/toast";
import { SidebarInset, SidebarProvider } from "@/client/components/ui/sidebar";
import { readCookie } from "@/shared/http";

// Every route renders inside its own error boundary (the router's default
// error component), so a page that fails leaves the sidebar, the header and the
// publish bar in place, and navigating away starts the next page afresh.
export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  const { t } = useTranslation();
  // The sidebar writes its state to this cookie on every toggle, but only server rendering reads it back,
  // and the admin renders in the browser alone.
  const sidebarOpen = readCookie(document.cookie, "sidebar_state") !== "false";

  return (
    <>
      <SidebarProvider
        defaultOpen={sidebarOpen}
        data-astronaut-cms
        className="h-svh overflow-hidden text-foreground print:h-auto print:overflow-visible"
      >
        {/* Printing a page prints its content alone, across as many sheets as it takes. */}
        <div className="contents print:hidden">
          <AppSidebar />
        </div>
        <SidebarInset className="min-w-0">
          <Header />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-6 print:overflow-visible print:p-0">
            <Outlet />
          </div>
          <PublishBar />
        </SidebarInset>
      </SidebarProvider>
      <Toaster containerAriaLabel={t(($) => $.layout.notifications)} />
    </>
  );
}
