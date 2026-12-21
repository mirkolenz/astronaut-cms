import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/client/components/ui/alert-dialog";
import { PAGE_ID } from "@/client/lib/page-focus";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  pendingLabel?: string;
  isPending?: boolean;
  variant?: "default" | "destructive";
  disabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Asks before an action runs.
 * Confirming never closes the dialog by itself, the caller closes it,
 * typically once the action succeeded, so it can show the pending state meanwhile.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  pendingLabel,
  isPending = false,
  variant = "default",
  disabled = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const isConfirmed = useRef(false);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (isOpen) return;

        isConfirmed.current = false;
        onCancel();
      }}
    >
      {/* What opened the dialog is often gone or disabled once the action ran. */}
      <AlertDialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        finalFocus={() => !isConfirmed.current || document.getElementById(PAGE_ID)}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t(($) => $.common.cancel)}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              isConfirmed.current = true;
              onConfirm();
            }}
            disabled={disabled || isPending}
            variant={variant}
          >
            {isPending && pendingLabel
              ? pendingLabel
              : (confirmLabel ?? t(($) => $.common.confirm))}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
