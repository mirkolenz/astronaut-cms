import { errorMessage } from "@/shared/errors";
import { inParallel } from "@/shared/parallel";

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
