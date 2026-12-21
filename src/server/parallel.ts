import { errorMessage } from "@/shared/errors";

/** How many reads may be in flight at once, which keeps a provider's rate limit in reach. */
const CONCURRENCY = 10;

/** `items` in consecutive groups of at most `size`, for an API that takes a bounded batch. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}

/** A worker pool: a fixed number of readers sharing one iterator, with no barriers. Results keep the order of `items`. */
export async function inParallel<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const cursor = items.entries();

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (const [index, item] of cursor) results[index] = await fn(item);
    }),
  );

  return results;
}

/** Runs `step` for every path, and names each one that failed rather than stopping at the first. */
export async function attemptAll(
  paths: readonly string[],
  step: (path: string) => Promise<void>,
): Promise<string[]> {
  const failures: string[] = [];

  await inParallel(paths, async (path) => {
    try {
      await step(path);
    } catch (err) {
      failures.push(`${path}: ${errorMessage(err)}`);
    }
  });

  return failures;
}

/** `response` with `release` run once its body has ended, failed or been cancelled, so a slot is held for the whole stream. */
export function releasedAfter(response: Response, release: () => void): Response {
  if (!response.body) {
    release();

    return response;
  }

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();

        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });

  return new Response(body, response);
}
