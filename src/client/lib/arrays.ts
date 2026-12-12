/** A copy of `items` with the item at `from` moved to `to`. */
export function arrayMove<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];

  next.splice(to, 0, ...next.splice(from, 1));

  return next;
}

/** The option that `value` names, which narrows a string a control hands back to the options' type. */
export function findOption<T extends string>(options: readonly T[], value: string): T | undefined {
  return options.find((option) => option === value);
}
