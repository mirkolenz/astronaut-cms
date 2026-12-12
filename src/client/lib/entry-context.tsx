import { createContext, use } from "react";

/** The file of the entry being edited, which relative asset references resolve against. */
export const EntryContext = createContext<string | undefined>(undefined);

export function useEntryContext(): string | undefined {
  return use(EntryContext);
}
