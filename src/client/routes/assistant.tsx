import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { loadAssistant } from "virtual:astronaut-cms/admin-features";
import { RouteNotFound } from "@/client/components/route-fallbacks";

export const Route = createFileRoute("/assistant")({
  component: loadAssistant ? lazyRouteComponent(loadAssistant, "AssistantPage") : RouteNotFound,
  // Split already, by the feature.
  codeSplitGroupings: [],
});
