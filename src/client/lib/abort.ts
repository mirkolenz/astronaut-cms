/** Waits for `promise` until `signal` aborts, which rejects with `reason` but cannot stop the work itself. */
export async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  reason?: Error,
): Promise<T> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const abort = () => reject(reason ?? signal.reason);

  if (signal.aborted) abort();

  signal.addEventListener("abort", abort, { once: true });

  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
