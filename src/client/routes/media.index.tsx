import { createFileRoute, redirect } from "@tanstack/react-router";
import { config } from "@/client/lib/config";
import { mediaLibraries } from "@/shared/media";

// The media opens in its first library, the repository's.
export const Route = createFileRoute("/media/")({
  beforeLoad: () => {
    const [library = "repo"] = mediaLibraries(config.media);

    throw redirect({ to: "/media/$library", params: { library }, replace: true });
  },
});
