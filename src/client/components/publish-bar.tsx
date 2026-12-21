import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import config from "@/client/lib/config";
import { signOut } from "@/client/lib/api";
import { errorMessage } from "@/shared/errors";
import { toastError } from "@/client/components/toast";
import { useBranchStatus, useChanges } from "@/client/queries/use-entries";
import { ChangeActions } from "@/client/components/changes/change-actions";

/**
 * Standing summary of the pending changeset, with the actions that resolve it.
 * It is shown for every backend, including local storage: writes go straight to
 * the working tree there, but git still knows what changed, so the same review
 * and discard flow applies.
 */
export function PublishBar() {
  const { t } = useTranslation();
  const status = useBranchStatus();
  const changes = useChanges();

  const count = changes.data?.length ?? 0;
  const changeRequestUrl = status.data?.changeRequestUrl;
  const changeRequestLabel =
    config.storageType === "gitlab"
      ? t(($) => $.publish.viewMergeRequest)
      : t(($) => $.publish.viewPullRequest);

  // The cookie is the session, so ending it is the server's to do. Reloading
  // afterwards is the point rather than a nicety: the admin holds fetched
  // repository content in memory and in the query cache, and on a shared machine
  // none of it may outlive the click. The reload re-renders the page anonymous,
  // which is the sign-in screen. A sign-out that failed reloads nothing, since
  // the session it did not end would sign the editor straight back in.
  const handleSignOut = () => {
    signOut().then(
      () => window.location.reload(),
      (error: unknown) =>
        toastError(t(($) => $.session.signOutFailed, { reason: errorMessage(error) })),
    );
  };

  return (
    <div className="border-t px-4 py-3 short:py-1.5 md:px-8 print:hidden">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3 text-sm">
          {count === 0 ? (
            <span className="truncate text-muted-foreground">{t(($) => $.changes.none)}</span>
          ) : (
            <Link
              to="/changes"
              className="truncate font-medium underline underline-offset-4 pointer-coarse:py-2.5"
            >
              {t(($) => $.changes.pending, { count })}
            </Link>
          )}
          {changeRequestUrl && (
            <a
              href={changeRequestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="truncate text-primary underline hover:text-primary/80"
            >
              {changeRequestLabel}
            </a>
          )}
        </div>
        <ChangeActions
          extra={
            config.storageType === "local"
              ? []
              : [{ label: t(($) => $.common.signOut), onSelect: handleSignOut, variant: "ghost" }]
          }
        />
      </div>
    </div>
  );
}
