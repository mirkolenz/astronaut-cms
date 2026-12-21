import { Check } from "lucide-react";

/** Marks a pressed toggle by more than its background. */
export function PressedCheck() {
  return <Check data-icon="inline-start" className="hidden group-aria-pressed/toggle:block" />;
}
