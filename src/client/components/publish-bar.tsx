import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import config from "@/client/lib/config";
import { signOut } from "@/client/lib/api";
import { currentEditor } from "@/client/lib/reauth";
import { errorMessage } from "@/shared/errors";
import { toastError } from "@/client/components/toast";
import { useChanges } from "@/client/queries/use-entries";
import { ChangeActions } from "@/client/components/changes/change-actions";
import { ConfirmDialog } from "@/client/components/confirm-dialog";

/**
 * Standing summary of the pending changeset, with the actions that resolve it.
 * It is shown for every backend, including local storage: writes go straight to
 * the working tree there, but git still knows what changed, so the same review
 * and discard flow applies.
 */
export function PublishBar() {
  const { t } = useTranslation();
  const changes = useChanges();
  const [confirming, setConfirming] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const editor = currentEditor();

  const count = changes.data?.changes.length ?? 0;

  const handleSignOut = async () => {
    setSigningOut(true);

    try {
      await signOut();
    } catch (error) {
      toastError(t(($) => $.session.signOutFailed, { reason: errorMessage(error) }));
      setSigningOut(false);
    }
  };

  return (
    <div className="border-t px-4 py-3 short:py-1.5 md:px-8 print:hidden">
      <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {changes.error ? (
            <span className="truncate text-muted-foreground">
              {t(($) => $.changes.unavailable)}
            </span>
          ) : changes.isPending ? (
            <span className="truncate text-muted-foreground">{t(($) => $.editors.loading)}</span>
          ) : count === 0 ? (
            <span className="truncate text-muted-foreground">{t(($) => $.changes.none)}</span>
          ) : (
            <Link
              to="/changes"
              className="truncate font-medium underline underline-offset-4 pointer-coarse:py-2.5"
            >
              {t(($) => $.changes.pending, { count })}
            </Link>
          )}
          {editor && config.storageType !== "local" && (
            <span className="truncate text-muted-foreground" title={editor.login}>
              <span className="sm:hidden">{editor.login}</span>
              <span className="hidden sm:inline">
                {t(($) => $.session.signedInAs, { login: editor.login })}
              </span>
            </span>
          )}
        </div>
        <ChangeActions
          extra={
            config.storageType === "local"
              ? []
              : [
                  {
                    label: t(($) => $.common.signOut),
                    onSelect: () => setConfirming(true),
                    disabled: signingOut,
                  },
                ]
          }
        />
      </div>
      <ConfirmDialog
        open={confirming}
        title={t(($) => $.common.signOut)}
        description={t(($) => $.session.signOutUnsaved)}
        confirmLabel={t(($) => $.common.signOut)}
        isPending={signingOut}
        onConfirm={() => void handleSignOut()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
