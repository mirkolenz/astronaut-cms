import { pages } from "virtual:astronaut-cms/ui";
import { config } from "@/client/lib/config";
import { iconFor } from "@/client/lib/icons";
import { siteUrl } from "@/client/lib/routes";

/** The bootstrap imports the editor only once it has set the authenticated configuration. */
export const sidebar = config.sidebar.map(({ key, label, icon, ...target }) => {
  const item = { key, label, icon: iconFor(icon) };

  if (target.kind === "link") {
    return { ...item, ...target, href: new URL(target.href, siteUrl(config.home)).href };
  }

  const load = pages[key];

  if (!load) throw new Error("Missing admin page. Reload the editor.");

  return { ...item, kind: target.kind, load } as const;
});
