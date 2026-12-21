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
