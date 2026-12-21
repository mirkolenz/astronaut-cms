import type { ComponentProps, ReactElement } from "react";
import { Shortcut } from "@/client/components/shortcut";
import { Button } from "@/client/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/client/components/ui/tooltip";

interface LabelTooltipProps {
  label: string;
  /** Keys that trigger the same action. */
  shortcut?: readonly string[];
  /** The trigger, which must forward its props and ref. */
  children: ReactElement;
}

/** Explains a control on hover with its label and shortcut. */
export function LabelTooltip({ label, shortcut, children }: LabelTooltipProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent>
        {label}
        {shortcut && <Shortcut keys={shortcut} />}
      </TooltipContent>
    </Tooltip>
  );
}

interface IconButtonProps extends Omit<ComponentProps<typeof Button>, "aria-label" | "title"> {
  /** Names the button for assistive technology and shows as its tooltip. */
  label: string;
  /** Keys that trigger the same action, shown in the tooltip. */
  shortcut?: readonly string[];
  /** Shown in place of a long label, so the tooltip stays one line. */
  tooltip?: string;
}

/** An icon-only button, always named and always explained on hover. */
export function IconButton({
  label,
  shortcut,
  tooltip = label,
  variant = "ghost",
  size = "icon-xs",
  ...props
}: IconButtonProps) {
  return (
    <LabelTooltip label={tooltip} shortcut={shortcut}>
      <Button variant={variant} size={size} aria-label={label} {...props} />
    </LabelTooltip>
  );
}
