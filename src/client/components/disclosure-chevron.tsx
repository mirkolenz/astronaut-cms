import { ChevronRight } from "lucide-react";
import { cn } from "cn";

/** Points right while closed and down while open, inside a collapsible trigger with the class `group/disclosure`. */
export function DisclosureChevron({ className }: { className?: string }) {
  return (
    <ChevronRight
      className={cn("transition-transform group-data-panel-open/disclosure:rotate-90", className)}
    />
  );
}
