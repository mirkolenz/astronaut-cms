import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { discardTarget, missingTargets, restoredReferences } from "@/client/lib/changes";
import { cmsKeys } from "@/client/lib/query-keys";
import { useOperation } from "@/client/hooks/use-operation";
import { useReferenceCheck } from "@/client/hooks/use-reference-check";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { useUnsavedChanges } from "@/client/stores/page-store";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { IconButton } from "@/client/components/icon-button";
import { ReferenceList, ReferenceSummary, ScanStatus } from "@/client/components/reference-summary";
import type { FileChange } from "@/shared/types";

/** Takes one change back. Its row is keyed by the digest, so a changed changeset closes the dialog. */
export function DiscardChange({
  change,
  changes,
  digest,
  name,
}: {
  change: FileChange;
  /** The changeset it is part of. */
  changes: readonly FileChange[];
  digest: string;
  name: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const check = useReferenceCheck(open ? discardTarget(change) : null, "discard");
  const missing = open && change.kind !== "added" ? missingTargets(changes, change) : [];
  const restored = useQuery({
    queryKey: cmsKeys.restoredReferences(digest, change.path),
    queryFn: () => restoredReferences(change, digest, missing),
    enabled: missing.length > 0,
    staleTime: Infinity,
  });
  const discard = useOperation("discard");
  const run = useRunMutation();
  const unsaved = useUnsavedChanges();

  return (
    <>
      <IconButton
        label={t(($) => $.changes.discardChange, { name })}
        tooltip={t(($) => $.common.discard)}
        disabled={unsaved}
        onClick={() => setOpen(true)}
      >
        <Undo2 />
      </IconButton>
      <ConfirmDialog
        open={open}
        title={t(($) => $.changes.discardChange, { name })}
        description={
          <div className="grid gap-2">
            <p>{t(($) => $.changes.discardChangeMessage)}</p>
            <ReferenceSummary check={check} />
            <ScanStatus pending={restored.isLoading} error={restored.error} />
            {!!restored.data?.length && (
              <ReferenceList
                title={t(($) => $.references.discardRestores)}
                references={restored.data}
              />
            )}
          </div>
        }
        confirmLabel={t(($) => $.common.discard)}
        pendingLabel={t(($) => $.publish.discarding)}
        isPending={discard.isPending}
        variant="destructive"
        // The warning is to be read before confirming.
        disabled={(!!check.target && check.pending) || restored.isLoading}
        onConfirm={() =>
          void run(
            discard,
            { digest, path: change.path },
            {
              messages: {
                loading: t(($) => $.publish.discarding),
                success: t(($) => $.changes.discarded),
              },
              onSuccess: () => setOpen(false),
            },
          )
        }
        onCancel={() => setOpen(false)}
      />
    </>
  );
}
