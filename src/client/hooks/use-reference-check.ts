import { useQuery } from "@tanstack/react-query";
import { cmsKeys } from "@/client/lib/query-keys";
import { toolContext } from "@/client/lib/tool-context";
import { readReferences, referrersIn, type Referrers } from "@/shared/reference-scan";
import {
  blockingReferences,
  referencesTo,
  type Reference,
  type ReferenceAction,
  type Target,
} from "@/shared/references";

/** What a scan for the target says about `action` on a target, which the server checks again. */
export interface ReferenceCheck<T extends Target = Target> {
  target: T | null;
  action: ReferenceAction;
  references: Reference[];
  /** The references that refuse the action, which only a deletion has. */
  blocking: Reference[];
  /** What a rename rewrites, and the revisions the scan read, which the write requires to still hold. */
  scan: Referrers | undefined;
  pending: boolean;
  /** A scan that never produced an answer, which must not read as "nothing references it". */
  error: Error | null;
  /** Whether the action may be confirmed. */
  ready: boolean;
}

/** The check of a dialog for `action` on `target`, while it is set. */
export function useReferenceCheck<T extends Target>(
  target: T | null,
  action: ReferenceAction,
): ReferenceCheck<T> {
  // Scanned anew by every dialog, as nothing else refuses a deletion.
  const { data, error, isFetching } = useQuery({
    queryKey: cmsKeys.referenceCheck(action, target),
    // A rename rewrites the draft alone, and only the draft can name what a discard takes back.
    queryFn: () =>
      readReferences(toolContext, target ? [target] : [], { ownOnly: action !== "delete" }),
    enabled: target !== null,
    staleTime: Infinity,
    gcTime: 0,
  });
  const references = target && data ? referencesTo(data.index, target) : [];
  const blocking = target && action === "delete" ? blockingReferences(target, references) : [];

  return {
    target,
    action,
    references,
    blocking,
    scan: target && data ? referrersIn(data, target) : undefined,
    pending: !data && !error,
    error: data ? null : error,
    // Not while scanning anew, such as after the deletion was refused as stale.
    ready: !!target && !!data && !isFetching && blocking.length === 0,
  };
}
