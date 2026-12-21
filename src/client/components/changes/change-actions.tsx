import { useEffect, useState, useSyncExternalStore } from "react";
import { matchQuery, useMutation } from "@tanstack/react-query";
import { Link, useMatch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { call } from "@/client/lib/api";
import { queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import config from "@/client/lib/config";
import { useChanges } from "@/client/queries/use-entries";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { ActionsMenu } from "@/client/components/actions-menu";
import { DeploymentButton } from "@/client/components/changes/deployment-button";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { ExternalLink } from "@/client/components/external-link";
import { Button, buttonVariants } from "@/client/components/ui/button";
import { DropdownMenuItem } from "@/client/components/ui/dropdown-menu";
import { useUnsavedChanges } from "@/client/stores/page-store";

const cache = queryClient.getQueryCache();
const subscribe = (notify: () => void) => cache.subscribe(notify);

type Decision = { action: "publish" | "discard"; digest: string };

interface BarAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}

export function ChangeActions({ extra = [] }: { extra?: BarAction[] }) {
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
  const remote = config.storageType !== "local";
  const { changes: files = [], digest = "", behind = false } = changes.data ?? {};
  const count = files.length;
  // Every change not already seen by the editor who made it has to have been opened,
  // which loads its comparison. A later save changes the digest and starts over.
  const reviewed = useSyncExternalStore(subscribe, () =>
    reviewing
      ? files.filter(
          ({ path, preReviewed }) =>
            preReviewed ||
            cache.find({ queryKey: [...cmsKeys.comparisons(digest), path], exact: true })?.state
              .status === "success",
        ).length
      : 0,
  );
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
  const canPublish = canDiscard && remote && ready;
  const stale = dialog?.digest !== digest;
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
  const menu: BarAction[] = [
    ...(reviewing && behind
      ? [{ label: t(($) => $.publish.update), onSelect: updateDraft, disabled: blocked }]
      : []),
    ...(reviewing && count
      ? [
          {
            label: t(($) => $.changes.discardAll),
            onSelect: () => setDialog({ action: "discard", digest }),
            disabled: !canDiscard,
          },
        ]
      : []),
    ...extra,
  ];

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

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {changes.error ? (
        <Button size="sm" variant="outline" onClick={() => void changes.refetch()}>
          {t(($) => $.common.retry)}
        </Button>
      ) : (
        remote &&
        !unsaved &&
        changes.data && <DeploymentButton target={count ? "preview" : "production"} />
      )}
      <ExternalLink
        href={config.deployments.site ?? config.home}
        className={buttonVariants({ variant: "outline", size: "sm" })}
      >
        {t(($) => $.publish.site)}
      </ExternalLink>
      {count > 0 && !reviewing && (
        <Link to="/changes" className={buttonVariants({ size: "sm" })}>
          {t(($) => $.publish.review)}
        </Link>
      )}
      {count > 0 && reviewing && remote && !ready && (
        <span className="text-muted-foreground text-sm">
          {t(($) => $.publish.reviewProgress, { reviewed, count })}
        </span>
      )}
      {count > 0 && reviewing && remote && (
        <Button
          size="sm"
          disabled={!canPublish}
          onClick={() => setDialog({ action: "publish", digest })}
        >
          {t(($) => $.publish.publish)}
        </Button>
      )}
      {menu.length > 0 && (
        <ActionsMenu size="icon-sm">
          {menu.map(({ label, onSelect, disabled }) => (
            <DropdownMenuItem key={label} onClick={onSelect} disabled={disabled}>
              {label}
            </DropdownMenuItem>
          ))}
        </ActionsMenu>
      )}
      <ConfirmDialog
        open={!!dialog}
        title={publishing ? t(($) => $.publish.confirmTitle) : t(($) => $.changes.discardAll)}
        description={
          stale ? (
            t(($) => $.publish.stale)
          ) : publishing ? (
            t(($) => $.publish.confirmMessage, { count })
          ) : (
            <>
              <p>{t(($) => $.changes.discardAllMessage, { count })}</p>
              {!remote && <p>{t(($) => $.changes.discardAllLocal)}</p>}
            </>
          )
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
