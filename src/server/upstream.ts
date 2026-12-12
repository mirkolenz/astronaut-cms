/** How long an upstream has to start answering, and how long a slow one has, such as one receiving an upload or a model gateway. */
const ANSWER_TIMEOUT = 30_000;
const SLOW_TIMEOUT = 300_000;

type Fetch = (input: Request | URL | string, init?: RequestInit) => Promise<Response>;

/**
 * `fetch` that gives up when no answer arrives in time, so a hung upstream cannot hold a request,
 * or a rate limit slot, forever. Only the wait for the answer is bounded, a body streams as long as it takes.
 */
export async function upstreamFetch(
  input: Request | URL | string,
  init: RequestInit = {},
  { slow = false, via = fetch }: { slow?: boolean; via?: Fetch } = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new DOMException("The upstream did not answer in time.", "TimeoutError")),
    slow ? SLOW_TIMEOUT : ANSWER_TIMEOUT,
  );
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;

  try {
    return await via(input, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}
