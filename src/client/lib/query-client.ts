import { QueryClient, type EnsureQueryDataOptions, type QueryKey } from "@tanstack/react-query";
import { isTransient } from "@/client/lib/errors";
import { errorCode } from "@/shared/errors";

// Module-level rather than created in the provider because `lib/api.ts` ages the
// cache itself after every write, and it is reached from far outside React: the
// assistant's tool loop, an agent calling in over WebMCP, a media upload.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Once, and only where asking again could help: a refusal answers the same.
      retry: (failures, error) => failures < 1 && isTransient(error),
    },
    // A write the provider holds back, such as a merge waiting for its checks,
    // succeeds once they finish, so it is asked again for up to ten minutes.
    mutations: {
      retry: (failures, error) => failures < 40 && errorCode(error) === "pending",
      retryDelay: 15_000,
    },
  },
});

/**
 * Holds a navigation until a query is cached, so the page paints with its
 * data instead of flashing a placeholder for the few milliseconds a fetch takes.
 * A failed query is left in the cache for the page to report.
 */
export async function preload<T, K extends QueryKey>(
  query: EnsureQueryDataOptions<T, Error, T, K>,
): Promise<void> {
  await queryClient.ensureQueryData(query).catch(() => undefined);
}
