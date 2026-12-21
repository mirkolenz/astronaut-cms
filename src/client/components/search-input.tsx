import { Input } from "@/client/components/ui/input";

interface SearchInputProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

export function SearchInput({ label, onChange, ...props }: SearchInputProps) {
  return (
    <Input
      {...props}
      type="search"
      placeholder={label}
      aria-label={label}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
