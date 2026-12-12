import { useMutation } from "@tanstack/react-query";
import type { OperationInput, OperationName } from "@/server/operations";
import { call } from "@/client/lib/api";

/** A mutation that runs one operation, taking the input the registry declares for it. */
export function useOperation<K extends OperationName>(op: K) {
  return useMutation({ mutationFn: (input: OperationInput<K>) => call(op, input) });
}
