import type { ComponentProps, ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/client/components/ui/select";

/** A choice among `options`, each shown by its `optionLabel`. */
export function OptionSelect<T extends string | number>({
  value,
  options,
  optionLabel = (option) => option,
  placeholder,
  onChange,
  icon,
  ...trigger
}: Omit<ComponentProps<typeof SelectTrigger>, "value" | "onChange"> & {
  value: T | null;
  options: readonly T[];
  optionLabel?: (option: T) => ReactNode;
  /** Shown while no option is chosen. */
  placeholder?: string;
  onChange: (value: T) => void;
  /** Shown in the trigger before the chosen option. */
  icon?: ReactNode;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger {...trigger}>
        {icon}
        <SelectValue>{value === null ? placeholder : optionLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {optionLabel(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
