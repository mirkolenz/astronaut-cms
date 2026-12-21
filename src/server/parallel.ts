import { errorMessage } from "@/shared/errors";
import { inParallel } from "@/shared/parallel";

/** How many files one batched read names, well inside both providers' query limits. */
export const BLOB_BATCH = 100;

/** `items` in consecutive groups of at most `size`, for an API that takes a bounded batch. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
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

/** The first bytes of `stream`, at least `limit` of them unless it ends before, with all of its bytes still to be read. */
export async function peek(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  limit: number,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array<ArrayBuffer>> }> {
  const [probe, body] = stream.tee();
  const reader = probe.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;

  while (size < limit) {
    const { done, value } = await reader.read();

    if (done) break;

    size += value.length;
    chunks.push(value);
  }

  // Not awaited, a branch of a tee settling its cancellation only with the other.
  void reader.cancel();

  return { head: await new Blob(chunks).bytes(), body };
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
