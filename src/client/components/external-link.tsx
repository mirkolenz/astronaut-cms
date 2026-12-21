import type { ComponentProps } from "react";

/** A link that opens in a new tab, with no access to the page that opened it. */
export function ExternalLink(props: ComponentProps<"a">) {
  return <a target="_blank" rel="noopener noreferrer" {...props} />;
}
