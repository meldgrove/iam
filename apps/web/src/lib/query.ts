import { MutationCache, QueryClient, type DefaultOptions } from "@tanstack/react-query";
import { ApiError } from "./api";

/**
 * The one rule for showing fresh data: after a change (a mutation that
 * succeeded) everything loaded counts as out of date. What is on screen loads
 * again before the mutation ends, the rest when it is shown next. No page has
 * to know where else its change shows, so send every change with useMutation.
 */
export function createQueryClient(defaultOptions: DefaultOptions): QueryClient {
  const client: QueryClient = new QueryClient({
    defaultOptions,
    mutationCache: new MutationCache({
      // Runs after the mutation's own onSuccess, which may open another page.
      onSettled: (_result, error) => (error ? undefined : client.invalidateQueries()),
    }),
  });
  return client;
}

export const queryClient = createQueryClient({
  queries: {
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
  },
  mutations: { retry: false },
});
