/** Resolves with the next task, by which time a command or an undo has committed. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));
