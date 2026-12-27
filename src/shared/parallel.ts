export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const ATTEMPTS = 5;
/** Longer waits are for whoever asked to hear of. */
const MAX_RETRY_WAIT = 60_000;

/** Runs `task` again, a few times at most, after the milliseconds `waitOf` names for a failure that may pass. */
export async function retrying<T>(
  task: () => Promise<T>,
  waitOf: (error: unknown, attempt: number) => number | undefined,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const wait = attempt < ATTEMPTS ? waitOf(error, attempt) : undefined;

      if (wait === undefined || wait > MAX_RETRY_WAIT) throw error;

      await sleep(wait);
    }
  }
}

/** A growing pause for a failure that names no wait. */
export const backoff = (attempt: number): number => 1000 * 2 ** (attempt - 1);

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
