import { createFileRoute, redirect } from "@tanstack/react-router";

// The pages a site adds are each a section of the sidebar, with nothing above them.
export const Route = createFileRoute("/pages/")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
