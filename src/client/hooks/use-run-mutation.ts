import type { UseMutationResult } from "@tanstack/react-query";
import { toast, toastError, type ToastAction } from "@/client/components/toast";
import { useWriteError, type WriteSubject } from "@/client/hooks/use-write-error";

interface RunOptions<TData> {
  /** Left out for a write whose result shows by itself, such as a reorder. */
  success?: string;
  onSuccess?: (data: TData) => void;
  /** Reacts to a failure besides toasting it, returning a way out to offer on the toast. */
  onError?: (error: Error) => ToastAction | undefined;
}

type RunMutation = <TData, TVariables, TContext>(
  mutation: UseMutationResult<TData, Error, TVariables, TContext>,
  variables: TVariables,
  options?: RunOptions<TData>,
) => void;

/** Runs a write the way every action does, toasting its success or its failure. */
export function useRunMutation(subject?: WriteSubject): RunMutation {
  const writeError = useWriteError(subject);

  return (mutation, variables, { success, onSuccess, onError } = {}) => {
    mutation.mutate(variables, {
      onSuccess: (data) => {
        onSuccess?.(data);

        if (success) toast(success, "success");
      },
      onError: (error) => toastError(writeError(error), onError?.(error)),
    });
  };
}
