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

// Prompts for a new entry id of a glob collection, reused by rename and
// duplicate. Enforces the same path rules as new-entry creation (slashes allowed
// for nested folders, the id its own slug) and rejects ids already taken in the
// collection, surfacing the reason inline.
export function EntryIdDialog({ existingIds, ...props }: EntryIdDialogProps) {
  const { t } = useTranslation();
  const refusal = usePathRefusal();

  return (
    <PathDialog
      label={t(($) => $.newEntryDialog.entryId)}
      placeholder={t(($) => $.newEntryDialog.placeholder)}
      hint={t(($) => $.newEntryDialog.validationHint)}
      validate={(id) =>
        refusal.id(id, { nested: true, slugged: true }, (value) => existingIds.includes(value))
      }
      {...props}
    />
  );
}
