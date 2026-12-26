import { pages } from "virtual:astronaut-cms/ui";
import { config } from "@/client/lib/config";
import { iconFor } from "@/client/lib/icons";

/** The bootstrap imports the editor only once it has set the authenticated configuration. */
export const sidebar = config.sidebar.map(({ key, label, icon, ...target }) => {
  const item = { key, label, icon: iconFor(icon) };

  if (target.kind === "link") return { ...item, ...target };

  const load = pages[key];

  if (!load) throw new Error("Missing admin page. Reload the editor.");

  return { ...item, kind: target.kind, load } as const;
});
