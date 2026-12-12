import type { ComponentProps, ReactNode } from "react";
import { findOption } from "@/client/lib/arrays";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/client/components/ui/select";

/** A choice among `options`, whose value the select hands back as the option it is rather than as a string. */
export function OptionSelect<T extends string>({
  value,
  options,
  render = (option) => option,
  onChange,
  icon,
  ...trigger
}: Omit<ComponentProps<typeof SelectTrigger>, "value" | "onChange"> & {
  value: T;
  options: readonly T[];
  render?: (option: T) => ReactNode;
  onChange: (value: T) => void;
  /** Shown in the trigger before the chosen option. */
  icon?: ReactNode;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const picked = findOption(options, next);

        if (picked !== undefined) onChange(picked);
      }}
    >
      <SelectTrigger {...trigger}>
        {icon}
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {render(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
