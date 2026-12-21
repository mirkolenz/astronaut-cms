import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { QueryKey, UseMutationResult } from "@tanstack/react-query";
import { toast } from "@/client/components/ui/toast";
import { toastError } from "@/client/components/toast";
import {
  useWriteError,
  type ShowValidation,
  type WriteSubject,
} from "@/client/hooks/use-write-error";
import { queryClient } from "@/client/lib/query-client";
import { errorCode, errorMessage } from "@/shared/errors";

type ToastOptions = Parameters<typeof toast.add>[0];

interface RunOptions<TData> {
  /** What its toast reads, left out for a write whose result shows by itself, such as a reorder. */
  messages?: { loading: string; success: string | ((data: TData) => ToastOptions) };
  onSuccess?: (data: TData) => void;
  onValidation?: ShowValidation;
  /** Loads what is stored anew, offered once the write was based on a version since replaced, and returns how the page takes it. */
  reload?: { queryKey: QueryKey; load: () => Promise<() => void> };
  /** Runs also while the mutation is on its way. Any other is dropped then, such as a second save with a soon stale version. */
  concurrent?: boolean;
}

export type RunMutation = <TData, TVariables, TContext>(
  mutation: UseMutationResult<TData, Error, TVariables, TContext>,
  variables: TVariables,
  options?: RunOptions<TData>,
) => void;

/**
 * Runs a write the way every action does, one toast following it from start to outcome.
 * The outcome shows even once the page that started the write is left,
 * while the callbacks are dropped with it. */
export function useRunMutation(subject?: WriteSubject): RunMutation {
  const { t } = useTranslation();
  const writeError = useWriteError(subject);
  const isMounted = useRef(false);
  const failure = useRef<{ id: string; offersReload: boolean }>(undefined);
  // The function that runs a mutation is the same in every render.
  const running = useRef(new Set<unknown>());

  useLayoutEffect(() => {
    isMounted.current = true;

    return () => {
      isMounted.current = false;

      // What it offers belongs to the page, each of which mounts anew for what it shows.
      if (failure.current?.offersReload) toast.close(failure.current.id);
    };
  }, []);

  return (mutation, variables, { messages, onSuccess, onValidation, reload, concurrent } = {}) => {
    const { mutateAsync } = mutation;

    if (!concurrent && running.current.has(mutateAsync)) return;

    running.current.add(mutateAsync);

    // What went wrong before is outdated by another attempt.
    if (failure.current) toast.close(failure.current.id);

    const id = messages && toast.add({ type: "loading", title: messages.loading });

    // The callbacks of `mutateAsync` run for the latest write alone, and others may still be on their way.
    // Added under the same id rather than through `toast.promise`,
    // which drops the outcome of a toast that was closed while loading.
    mutateAsync(variables).then(
      (data) => {
        running.current.delete(mutateAsync);

        if (isMounted.current) onSuccess?.(data);

        if (!messages) return;

        const { success } = messages;

        toast.add({
          id,
          type: "success",
          ...(typeof success === "string" ? { title: success } : success(data)),
        });
      },
      (error: Error) => {
        running.current.delete(mutateAsync);

        const stale = isMounted.current && errorCode(error) === "staleVersion" ? reload : undefined;

        if (stale) void queryClient.invalidateQueries({ queryKey: stale.queryKey });

        const shown: string = toast.add({
          id,
          type: "error",
          priority: "high",
          title: writeError(error, isMounted.current ? onValidation : undefined),
          actionProps: stale && {
            children: t(($) => $.entry.reload),
            onClick: () => {
              // Once, since another click would discard what is edited after the first.
              toast.close(shown);
              void stale.load().then(
                (restore) => {
                  if (isMounted.current) restore();
                },
                (failed: unknown) => toastError(errorMessage(failed)),
              );
            },
          },
        });

        failure.current = { id: shown, offersReload: stale !== undefined };
      },
    );
  };
}
