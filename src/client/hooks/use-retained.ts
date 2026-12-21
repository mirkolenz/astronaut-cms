import { useState } from "react";

/** The latest value that was not null, so a dialog keeps its content while it closes. */
export function useRetained<T>(value: T | null): T | null {
  const [retained, setRetained] = useState(value);

  if (value !== null && value !== retained) setRetained(value);

  return value ?? retained;
}
