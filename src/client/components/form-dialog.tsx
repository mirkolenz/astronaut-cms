import type { ReactNode } from "react";
import { cn } from "cn";
import { Dialog, DialogContent } from "@/client/components/ui/dialog";

interface FormDialogProps {
  open: boolean;
  className?: string;
  showCloseButton?: boolean;
  /** Mounted only while open, so state held below starts fresh with every opening. */
  children: ReactNode;
  onCancel: () => void;
}

/** The frame of a dialog that is dismissed through its own Cancel button, unless it shows a corner X. */
export function FormDialog({
  open,
  className,
  showCloseButton = false,
  children,
  onCancel,
}: FormDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) onCancel();
      }}
    >
      <DialogContent showCloseButton={showCloseButton} className={cn("sm:max-w-sm", className)}>
        {children}
      </DialogContent>
    </Dialog>
  );
}
