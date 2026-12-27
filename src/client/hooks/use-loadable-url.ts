import { useEffect, useState } from "react";

/** How long a file that failed waits for its one further try, past a rate limit counted by the minute. */
const RETRY_DELAY = 65_000;

/**
 * The first of `urls` that loads, each another form of the same media and the last the original.
 * None while all have failed, which leaves the element out, until the last is tried once more.
 */
export function useLoadableUrl(urls: readonly string[]) {
  const original = urls.at(-1);
  const [failed, setFailed] = useState({ original, count: 0, waiting: false });
  const { count, waiting } = failed.original === original ? failed : { count: 0, waiting: false };
  const retries = waiting && count === urls.length;

  useEffect(() => {
    if (!retries) return;

    const timer = setTimeout(() => setFailed((last) => ({ ...last, waiting: false })), RETRY_DELAY);

    return () => clearTimeout(timer);
  }, [original, retries]);

  return {
    url: waiting ? undefined : (urls[count] ?? original),
    onError: () => setFailed({ original, count: count + 1, waiting: count + 1 >= urls.length }),
  };
}
