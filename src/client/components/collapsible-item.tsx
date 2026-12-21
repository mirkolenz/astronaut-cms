import type { ComponentProps, ReactNode } from "react";
import { cn } from "cn";
import { CollapsiblePanel } from "@/client/components/collapsible-panel";
import { DisclosureChevron } from "@/client/components/disclosure-chevron";
import { Collapsible, CollapsibleTrigger } from "@/client/components/ui/collapsible";
import { Item, ItemActions, ItemContent, ItemMedia } from "@/client/components/ui/item";

interface CollapsibleItemProps
  extends
    Omit<ComponentProps<typeof Item>, "render">,
    Pick<ComponentProps<typeof Collapsible>, "open"> {
  onOpenChange?: (open: boolean) => void;
  /** Shown before the trigger, such as a drag handle. */
  handle?: ReactNode;
  /** Shown next to the chevron. */
  icon?: ReactNode;
  /** What the trigger names the row by. */
  label: ReactNode;
  /** Shown after the trigger. */
  actions?: ReactNode;
  /** What the open row shows. */
  children: ReactNode;
}

/** A row of a list that unfolds into a card, by a trigger with a chevron. */
export function CollapsibleItem({
  open,
  onOpenChange,
  handle,
  icon,
  label,
  actions,
  className,
  children,
  ...props
}: CollapsibleItemProps) {
  return (
    <Item
      variant="outline"
      className={cn("gap-y-0 not-data-open:hover:bg-muted data-open:border-border", className)}
      render={<Collapsible open={open} onOpenChange={onOpenChange} />}
      {...props}
    >
      {handle}
      <CollapsibleTrigger className="group/disclosure flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <ItemMedia variant="icon" className="text-muted-foreground">
          <DisclosureChevron />
          {icon}
        </ItemMedia>
        <ItemContent className="min-w-0">{label}</ItemContent>
      </CollapsibleTrigger>
      {actions && <ItemActions>{actions}</ItemActions>}
      <div className="min-w-0 basis-full">
        <CollapsiblePanel className="pt-4">{children}</CollapsiblePanel>
      </div>
    </Item>
  );
}
