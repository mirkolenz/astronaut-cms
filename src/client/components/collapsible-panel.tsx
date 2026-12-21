import type { ReactNode } from "react";
import { CollapsibleContent } from "@/client/components/ui/collapsible";

/** The content of a collapsible, which unfolds instead of appearing. */
export function CollapsiblePanel({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    // Wider than its content, so the fold does not cut off the focus ring of a control.
    <CollapsibleContent className="-mx-1 h-(--collapsible-panel-height) overflow-hidden px-1 transition-[height] duration-200 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none">
      <div className={className}>{children}</div>
    </CollapsibleContent>
  );
}
