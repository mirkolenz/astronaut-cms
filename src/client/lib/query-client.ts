import { QueryClient, type EnsureQueryDataOptions, type QueryKey } from "@tanstack/react-query";
import { isTransient, retryDelayOf } from "@/client/lib/errors";
import { errorCode } from "@/shared/errors";

/** Longest wait a query sits out unseen, anything longer is for the page to report. */
const MAX_RETRY_WAIT = 10_000;

// Module-level, as `lib/api.ts` ages the cache after every write, from outside React too.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Once, and only where asking again could help: a refusal answers the same.
      retry: (failures, error) =>
        failures < 1 && isTransient(error) && retryDelayOf(error) <= MAX_RETRY_WAIT,
      retryDelay: (_, error) => Math.max(1000, retryDelayOf(error)),
    },
    // A write the provider holds back, such as a merge waiting for checks, is asked again for ten minutes.
    mutations: {
      retry: (failures, error) => failures < 40 && errorCode(error) === "pending",
      retryDelay: 15_000,
    },
  },
});

/** Holds a navigation until a query is cached, so the page paints with its data. A failure is left for the page to report. */
export async function preload<T, K extends QueryKey>(
  query: EnsureQueryDataOptions<T, Error, T, K>,
): Promise<void> {
  await queryClient.ensureQueryData(query).catch(() => undefined);
}
