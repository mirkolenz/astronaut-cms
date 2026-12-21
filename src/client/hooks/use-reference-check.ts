import { useQuery } from "@tanstack/react-query";
import { referencesQuery } from "@/client/queries/use-media";
import {
  blockingReferences,
  referencesTo,
  type Reference,
  type ReferenceAction,
  type Target,
} from "@/shared/references";

/** What the cached reference index says about `action` on a target, which the server checks again. */
export interface ReferenceCheck<T extends Target = Target> {
  target: T | null;
  action: ReferenceAction;
  references: Reference[];
  /** The references that refuse the action, which only a deletion has. */
  blocking: Reference[];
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
  const { data: index, error } = useQuery({ ...referencesQuery, enabled: target !== null });
  const references = target && index ? referencesTo(index, target) : [];
  const blocking = target && action === "delete" ? blockingReferences(target, references) : [];

  return {
    target,
    action,
    references,
    blocking,
    pending: !index && !error,
    error: index ? null : error,
    ready: !!target && !!index && blocking.length === 0,
  };
}
