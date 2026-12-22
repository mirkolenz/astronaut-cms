export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Runs at most `limit` of the tasks given to it at once, the others waiting their turn. */
export function limiter(limit: number) {
  let free = limit;
  const waiting: (() => void)[] = [];

  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));

    try {
      return await task();
    } finally {
      const next = waiting.shift();

      // The turn passes on, or is given back.
      if (next) next();
      else free++;
    }
  };
}

/** How many tasks may be in flight at once, which keeps a provider's rate limit in reach. */
const CONCURRENCY = 10;

/** A worker pool: a fixed number of workers sharing one iterator, with no barriers. Results keep the order of `items`. */
export async function inParallel<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  concurrency = CONCURRENCY,
): Promise<R[]> {
  const results: R[] = [];
  const cursor = items.entries();

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (const [index, item] of cursor) results[index] = await fn(item);
    }),
  );

  return results;
}

/** `items` in consecutive groups of at most `size`, for an API that takes a bounded batch. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}
