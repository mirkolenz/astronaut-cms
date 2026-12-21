import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useBlocker } from "@tanstack/react-router";
import { ConfirmDialog } from "@/client/components/confirm-dialog";

export function useUnsavedChangesBlocker(isDirty: boolean) {
  const blocker = useBlocker({
    shouldBlockFn: () => isDirty,
    enableBeforeUnload: () => isDirty,
    withResolver: true,
  });

  // Such as once a save that was running has succeeded.
  useEffect(() => {
    if (!isDirty && blocker.status === "blocked") blocker.proceed();
  }, [isDirty, blocker]);

  return blocker;
}

/** Asks before unsaved edits are thrown away. */
export function DiscardDialog({
  open,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  return (
    <ConfirmDialog
      open={open}
      title={t(($) => $.entry.unsavedChanges)}
      description={t(($) => $.entry.unsavedChangesMessage)}
      confirmLabel={t(($) => $.common.discard)}
      variant="destructive"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function UnsavedChangesDialog({
  blocker,
}: {
  blocker: ReturnType<typeof useUnsavedChangesBlocker>;
}) {
  return (
    <DiscardDialog
      open={blocker.status === "blocked"}
      onConfirm={() => blocker.status === "blocked" && blocker.proceed()}
      onCancel={() => blocker.status === "blocked" && blocker.reset()}
    />
  );
}
