import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PathDialog } from "@/client/components/path-dialog";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";

interface EntryIdDialogProps {
  open: boolean;
  title: string;
  confirmLabel: string;
  pendingLabel?: string;
  isPending?: boolean;
  initialValue?: string;
  requireChange?: boolean;
  existingIds: string[];
  /** Keeps the dialog from submitting, while what it shows below the field is still unsettled. */
  disabled?: boolean;
  children?: ReactNode;
  onSubmit: (id: string) => void;
  onCancel: () => void;
}

// Names an entry of a glob collection by the rules of a new entry, refusing ids already taken.
export function EntryIdDialog({ existingIds, ...props }: EntryIdDialogProps) {
  const { t } = useTranslation();
  const refusal = usePathRefusal();

  return (
    <PathDialog
      label={t(($) => $.newEntryDialog.entryId)}
      placeholder={t(($) => $.newEntryDialog.placeholder)}
      hint={t(($) => $.validation.nestedCharacters)}
      validate={(id) =>
        refusal.id(id, { nested: true, slugged: true }, (value) => existingIds.includes(value))
      }
      {...props}
    />
  );
}
