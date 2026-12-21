import { useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { matchesShortcut, useShortcut } from "@/client/hooks/use-shortcut";
import { Shortcut } from "@/client/components/shortcut";
import { Button } from "@/client/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/client/components/ui/tooltip";

import config from "@/client/lib/config";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { ConfirmDialog } from "@/client/components/confirm-dialog";

const SAVE = ["mod", "S"];

interface SaveProps {
  /** Whether there is anything to save or cancel, as with a draft even without changes. */
  dirty: boolean;
  saving: boolean;
  onSave: (afterSave?: () => void) => void;
}

interface SaveActionsProps extends SaveProps {
  onCancel: () => void;
  confirmCancel?: boolean;
  canPreview?: boolean;
  /** Where the save shortcut works: anywhere on the page, or only where `saveOnKey` handles it. */
  shortcut: "page" | "none";
}

function saveIfDirty({ dirty, saving, onSave }: SaveProps): void {
  if (dirty && !saving) onSave();
}

/** Saves on the save shortcut pressed inside an element, instead of the browser saving the page. */
export function saveOnKey(event: KeyboardEvent, props: SaveProps): void {
  if (!matchesShortcut(event, SAVE)) return;

  event.preventDefault();
  saveIfDirty(props);
}

// Keeps the focus once there is nothing left to save or cancel.
const FOCUSABLE = {
  focusableWhenDisabled: true,
  className: "data-disabled:pointer-events-none data-disabled:opacity-50",
};

/** Cancel and Save for an entry's edits, the same wherever an entry is edited. */
export function SaveActions({
  dirty,
  saving,
  onSave,
  onCancel,
  confirmCancel = true,
  canPreview = true,
  shortcut,
}: SaveActionsProps) {
  const { t } = useTranslation();

  const [confirming, setConfirming] = useState(false);
  const build = useOperation("buildBranch");
  const run = useRunMutation();

  useShortcut(SAVE, () => saveIfDirty({ dirty, saving, onSave }), shortcut === "page");

  return (
    <>
      <Button
        {...FOCUSABLE}
        variant="outline"
        onClick={() => (confirmCancel ? setConfirming(true) : onCancel())}
        disabled={!dirty || saving}
      >
        {t(($) => $.common.cancel)}
      </Button>
      <ConfirmDialog
        open={confirming}
        title={t(($) => $.entry.unsavedChanges)}
        description={t(($) => $.entry.unsavedChangesMessage)}
        confirmLabel={t(($) => $.common.discard)}
        variant="destructive"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          onCancel();
        }}
      />
      {dirty && canPreview && config.deployments.preview && (
        <Button
          variant="outline"
          disabled={saving || build.isPending}
          onClick={() => onSave(() => run(build, {}))}
        >
          {t(($) => $.publish.savePreview)}
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger
          render={<Button {...FOCUSABLE} onClick={() => onSave()} disabled={!dirty || saving} />}
        >
          {saving ? t(($) => $.common.saving) : t(($) => $.common.save)}
        </TooltipTrigger>
        <TooltipContent>
          <Shortcut keys={SAVE} />
        </TooltipContent>
      </Tooltip>
    </>
  );
}
