import type { ComponentProps } from "react";
import { Popover } from "@base-ui/react/popover";
import { cn } from "cn";

/** A popup next to a part of the text, which leaves the focus there. */
export function Floating({
  open = true,
  onOpenChange,
  anchor,
  side,
  align,
  className,
  ...props
}: Pick<Popover.Root.Props, "open" | "onOpenChange"> &
  Pick<Popover.Positioner.Props, "anchor" | "side" | "align"> &
  ComponentProps<typeof Popover.Popup>) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          side={side}
          align={align}
          sideOffset={8}
          className="isolate z-40"
        >
          <Popover.Popup
            data-editor-popup
            initialFocus={false}
            finalFocus={false}
            className={cn(
              "rounded-3xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-foreground/5 outline-none dark:ring-foreground/10",
              className,
            )}
            {...props}
          />
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
