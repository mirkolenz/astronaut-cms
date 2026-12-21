import { createFileRoute, redirect } from "@tanstack/react-router";

// The collections are listed on the start page.
export const Route = createFileRoute("/collections/")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
