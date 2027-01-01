import { useEffect, useState } from "react";
import { matchQuery, useMutation } from "@tanstack/react-query";
import { Link, useMatch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { call } from "@/client/lib/api";
import { queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import { config } from "@/client/lib/config";
import { siteUrl } from "@/client/lib/routes";
import { useChanges, useReviewed } from "@/client/queries/use-entries";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { DeploymentButton } from "@/client/components/changes/deployment-button";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { ExternalLink } from "@/client/components/external-link";
import { Button, buttonVariants } from "@/client/components/ui/button";
import { useUnsavedChanges } from "@/client/stores/page-store";

type Decision = { action: "publish" | "discard"; digest: string };

/** Standing summary of the pending changeset, with the actions that resolve it. */
export function PublishBar() {
  const { t } = useTranslation();
  const reviewing = useMatch({ from: "/changes", shouldThrow: false });
  // Only a review has to hear of changes made elsewhere while it is open.
  const changes = useChanges(!!reviewing);
  const [dialog, setDialog] = useState<Decision>();
  const publishing = dialog?.action === "publish";
  const submit = useMutation({
    mutationFn: ({ action, digest }: Decision) => call(action, { digest }),
  });
  const update = useOperation("update");
  const run = useRunMutation();
  const unsaved = useUnsavedChanges();
  const { changes: files = [], digest = "", behind = false } = changes.data ?? {};
  const count = files.length;
  // Publishing takes having seen every change. A later save changes the digest and starts over.
  const reviewed = useReviewed(files, digest).filter(Boolean).length;
  const ready = count > 0 && reviewed === count;

  // A new changeset starts the review over, so the comparisons of earlier ones go.
  useEffect(() => {
    if (!digest) return;

    queryClient.removeQueries({
      queryKey: cmsKeys.comparisons(),
      predicate: (query) => !matchQuery({ queryKey: cmsKeys.comparisons(digest) }, query),
    });
  }, [digest]);

  const busy = submit.isPending || update.isPending || changes.isFetching;
  const blocked = busy || unsaved || !!changes.error;
  const canDiscard = !!reviewing && count > 0 && !blocked;
  const canPublish = canDiscard && ready;
  // A closing dialog has no decision left to be stale.
  const stale = !!dialog && dialog.digest !== digest;
  const canConfirm = !stale && (publishing ? canPublish : canDiscard);
  const close = () => setDialog(undefined);
  const updateDraft = () =>
    run(
      update,
      {},
      {
        messages: { loading: t(($) => $.publish.updating), success: t(($) => $.publish.updated) },
      },
    );

  // A dialog left open when the review was left would be there again on coming back.
  if (!reviewing && dialog) setDialog(undefined);

  const confirm = () => {
    if (!dialog || !canConfirm) return;

    void run(submit, dialog, {
      messages: publishing
        ? { loading: t(($) => $.publish.publishing), success: t(($) => $.publish.published) }
        : { loading: t(($) => $.publish.discarding), success: t(($) => $.changes.discarded) },
      onSuccess: close,
    });
  };

  const status = changes.error
    ? t(($) => $.changes.failedLoad)
    : changes.isPending
      ? t(($) => $.editors.loading)
      : count === 0
        ? t(($) => $.changes.none)
        : reviewing && !ready
          ? t(($) => $.publish.reviewProgress, { reviewed, count })
          : t(($) => $.changes.pending, { count });

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-4 py-3 short:py-1.5 md:px-8 print:hidden">
      <span className={cn("truncate text-sm", count ? "font-medium" : "text-muted-foreground")}>
        {status}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {changes.error
          ? // The review reports the failure itself, with the same way out.
            !reviewing && (
              <Button size="sm" variant="outline" onClick={() => void changes.refetch()}>
                {t(($) => $.common.retry)}
              </Button>
            )
          : !unsaved &&
            changes.data && <DeploymentButton target={count ? "preview" : "production"} />}
        <ExternalLink
          href={siteUrl(config.deployments.site ?? config.home)}
          className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
        >
          {t(($) => $.publish.site)}
        </ExternalLink>
        {reviewing && behind && (
          <Button size="sm" variant="outline" onClick={updateDraft} disabled={blocked}>
            {t(($) => $.publish.update)}
          </Button>
        )}
        {count > 0 &&
          (reviewing ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!canDiscard}
                onClick={() => setDialog({ action: "discard", digest })}
              >
                {t(($) => $.changes.discardAll)}
              </Button>
              <Button
                size="sm"
                disabled={!canPublish}
                onClick={() => setDialog({ action: "publish", digest })}
              >
                {t(($) => $.publish.publish)}
              </Button>
            </>
          ) : (
            <Link to="/changes" className={buttonVariants({ size: "sm" })}>
              {t(($) => $.publish.review)}
            </Link>
          ))}
      </div>
      <ConfirmDialog
        open={!!dialog}
        title={publishing ? t(($) => $.publish.confirmTitle) : t(($) => $.changes.discardAll)}
        description={
          stale
            ? t(($) => $.publish.stale)
            : publishing
              ? t(($) => $.publish.confirmMessage, { count })
              : t(($) => $.changes.discardAllMessage, { count })
        }
        confirmLabel={publishing ? t(($) => $.publish.confirm) : t(($) => $.common.discard)}
        disabled={!canConfirm}
        isPending={submit.isPending}
        variant={publishing ? "default" : "destructive"}
        onConfirm={confirm}
        onCancel={close}
      />
    </div>
  );
}
