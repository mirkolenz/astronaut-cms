import { useState } from "react";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import config from "@/client/lib/config";
import { describeChange } from "@/client/lib/changes";
import { useBranchStatus, useChanges } from "@/client/queries/use-entries";
import { useIsMobile } from "@/client/hooks/use-mobile";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { ActionsMenu } from "@/client/components/actions-menu";
import { DeploymentButton } from "@/client/components/changes/deployment-button";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { Button, buttonVariants } from "@/client/components/ui/button";
import { DropdownMenuItem } from "@/client/components/ui/dropdown-menu";
import { toastError } from "@/client/components/toast";
import { changesetDigest } from "@/shared/digest";
import type { FileChange } from "@/shared/types";
import { clearReviews, useReviewedCount } from "@/client/stores/review-store";
import { useUnsavedChanges } from "@/client/stores/page-store";

/** A secondary action of the bar, a button where there is room and a menu item where there is not. */
interface BarAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  variant?: "outline" | "ghost";
}

/** Whether discarding `changes` removes the entry `open`, one the changeset added or renamed to. */
function removesEntry(changes: FileChange[], open: { collection: string; entry: string }): boolean {
  return changes.some((change) => {
    const { kind, collection, entryId } = describeChange(change);

    return (
      (kind === "added" || kind === "renamed") &&
      collection === open.collection &&
      entryId === open.entry
    );
  });
}

/**
 * Publish, update and discard for the changeset as a whole. Nothing here acts on
 * a single change: the changeset is the unit the user decides about, which is
 * what lets the assistant write freely without asking permission per tool call.
 *
 * Publishing requires every change to have been opened on the Changes screen
 * and an explicit acceptance of editorial responsibility. `extra` actions
 * follow the changeset's own, and on a narrow screen all of them share one menu.
 */
export function ChangeActions({ extra = [] }: { extra?: BarAction[] }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const narrow = useIsMobile();
  const status = useBranchStatus();
  const changes = useChanges();
  const publish = useOperation("publish");
  const update = useOperation("update");
  const discard = useOperation("discard");
  const run = useRunMutation();
  // None of these includes edits the open editor has not saved, so they are named before.
  const unsaved = useUnsavedChanges();
  const openEntry = useMatch({ from: "/collections/$collection/$entry", shouldThrow: false });
  const [confirming, setConfirming] = useState<"publish" | "update" | "discard" | null>(null);
  const [digesting, setDigesting] = useState(false);

  const { publish: publishMode, update: canUpdate } = config.capabilities;
  const count = changes.data?.length ?? 0;
  const reviewed = useReviewedCount(changes.data ?? []);
  const behind = status.data?.behind ?? 0;
  const busy = publish.isPending || update.isPending || discard.isPending || changes.isFetching;
  const unsavedNote = unsaved && <p className="mt-2">{t(($) => $.changes.unsavedEdits)}</p>;

  // Only what this tab has shown is published: the digest pins the changeset to
  // the reviewed snapshot, and the server refuses it once the branch moved on.
  const confirmPublish = async (): Promise<void> => {
    if (!changes.data || reviewed < count) {
      setConfirming(null);
      toastError(t(($) => $.publish.stale));

      return;
    }

    // Pending from the first click, since hashing the changeset takes a moment before the mutation starts.
    setDigesting(true);
    const digest = await changesetDigest(changes.data).finally(() => setDigesting(false));

    run(
      publish,
      { digest },
      {
        messages: {
          loading: t(($) => $.publish.publishing),
          success:
            publishMode !== "pull-request"
              ? t(($) => $.publish.published)
              : config.storageType === "gitlab"
                ? t(($) => $.publish.mergeRequestOpened)
                : t(($) => $.publish.pullRequestOpened),
        },
        onSuccess: () => {
          setConfirming(null);
          clearReviews();
        },
      },
    );
  };

  const runUpdate = () =>
    run(
      update,
      {},
      {
        messages: {
          loading: t(($) => $.publish.updating),
          success: t(($) => $.publish.updated),
        },
        onSuccess: () => setConfirming(null),
      },
    );

  const runDiscard = () => {
    const discarded = changes.data ?? [];

    run(
      discard,
      {},
      {
        messages: {
          loading: t(($) => $.publish.discarding),
          success: t(($) => $.changes.discarded),
        },
        onSuccess: () => {
          setConfirming(null);
          clearReviews();

          // An entry that only the changeset held is gone, so its collection is what is left to show.
          if (openEntry && removesEntry(discarded, openEntry.params)) {
            void navigate({
              to: "/collections/$collection",
              params: { collection: openEntry.params.collection },
              ignoreBlocker: true,
            });
          }
        },
      },
    );
  };

  const secondary: BarAction[] = [
    ...(canUpdate
      ? [
          {
            label: update.isPending ? t(($) => $.publish.updating) : t(($) => $.publish.update),
            onSelect: () => (unsaved ? setConfirming("update") : runUpdate()),
            disabled: busy || behind === 0,
          },
        ]
      : []),
    {
      label: discard.isPending ? t(($) => $.publish.discarding) : t(($) => $.changes.discardAll),
      onSelect: () => setConfirming("discard"),
      disabled: busy || count === 0,
    },
  ];

  const buttons = (actions: BarAction[]) =>
    actions.map(({ label, onSelect, disabled, variant = "outline" }) => (
      <Button key={label} variant={variant} size="sm" onClick={onSelect} disabled={disabled}>
        {label}
      </Button>
    ));

  return (
    <div className="flex shrink-0 items-center gap-2">
      {/* Only a publish that merged deploys the site, so only then is it followed. */}
      {publishMode === "direct" && publish.isSuccess && <DeploymentButton target="production" />}
      {!narrow && buttons(secondary)}
      <DeploymentButton target="preview" />
      {publishMode &&
        (reviewed < count ? (
          <Link to="/changes" className={buttonVariants({ size: "sm" })}>
            {t(($) => $.publish.review)}
          </Link>
        ) : (
          <Button size="sm" onClick={() => setConfirming("publish")} disabled={busy || count === 0}>
            {publish.isPending ? t(($) => $.publish.publishing) : t(($) => $.publish.publish)}
          </Button>
        ))}
      {narrow ? (
        <ActionsMenu size="icon-sm">
          {[...secondary, ...extra].map(({ label, onSelect, disabled }) => (
            <DropdownMenuItem key={label} onClick={onSelect} disabled={disabled}>
              {label}
            </DropdownMenuItem>
          ))}
        </ActionsMenu>
      ) : (
        buttons(extra)
      )}

      <ConfirmDialog
        open={confirming === "publish"}
        title={t(($) => $.publish.confirmTitle)}
        description={
          <>
            <p>{t(($) => $.publish.confirmMessage)}</p>
            {unsavedNote}
          </>
        }
        confirmLabel={t(($) => $.publish.confirm)}
        pendingLabel={t(($) => $.publish.publishing)}
        isPending={digesting || publish.isPending}
        onConfirm={() => void confirmPublish()}
        onCancel={() => setConfirming(null)}
      />

      <ConfirmDialog
        open={confirming === "update"}
        title={t(($) => $.publish.update)}
        description={
          <>
            <p>{t(($) => $.publish.updateMessage)}</p>
            {unsavedNote}
          </>
        }
        confirmLabel={t(($) => $.publish.update)}
        pendingLabel={t(($) => $.publish.updating)}
        isPending={update.isPending}
        onConfirm={runUpdate}
        onCancel={() => setConfirming(null)}
      />

      <ConfirmDialog
        open={confirming === "discard"}
        title={t(($) => $.changes.discardAll)}
        description={
          <>
            <p>{t(($) => $.changes.discardAllMessage, { count })}</p>
            {config.storageType === "local" && (
              <p className="mt-2">{t(($) => $.changes.discardAllLocal)}</p>
            )}
            {unsavedNote}
            <ul className="mt-2 max-h-48 overflow-y-auto font-mono text-xs">
              {changes.data?.map((change) => (
                <li key={change.path} className="truncate">
                  {change.path}
                </li>
              ))}
            </ul>
          </>
        }
        confirmLabel={t(($) => $.common.discard)}
        pendingLabel={t(($) => $.publish.discarding)}
        isPending={discard.isPending}
        variant="destructive"
        onConfirm={runDiscard}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}
