import { useEntries } from "@/client/queries/use-entries";
import { basename } from "pathe";
import { useTranslation } from "react-i18next";
import type { ReferenceCheck } from "@/client/hooks/use-reference-check";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { referenceLabel } from "@/client/lib/reference-label";
import { useRetained } from "@/client/hooks/use-retained";
import { blockingReferences, isMedia, type Reference, type Target } from "@/shared/references";
import { isTransactionalMedia } from "@/shared/media";

export function ReferenceList({ title, references }: { title: string; references: Reference[] }) {
  return (
    <div>
      <p>{title}</p>
      <ul className="mt-2 max-h-40 list-disc overflow-auto pl-5 text-xs">
        {references.map((reference, i) => (
          <li key={i}>{referenceLabel(reference)}</li>
        ))}
      </ul>
    </div>
  );
}

/** Says that a reference scan is running or has failed. */
export function ScanStatus({ pending, error }: Pick<ReferenceCheck, "pending" | "error">) {
  const { t } = useTranslation();

  if (error) return <p>{t(($) => $.media.referencesUnavailable, { message: error.message })}</p>;

  return pending && <p>{t(($) => $.media.scanningReferences)}</p>;
}

/** What an action does to the references reaching its target, a rename updating the declared ones and breaking the rest. */
export function ReferenceSummary({
  check: { target, action, references, blocking, pending, error },
}: {
  check: ReferenceCheck;
}) {
  const { t } = useTranslation();

  if (!target) return null;

  if (error || pending) return <ScanStatus pending={pending} error={error} />;

  if (blocking.length > 0) {
    return <ReferenceList title={t(($) => $.references.deleteBlocked)} references={blocking} />;
  }

  if (action === "delete") return null;

  // A discard is not refused, so what it breaks is only listed.
  if (action === "discard") {
    const dangling = blockingReferences(target, references);

    return (
      dangling.length > 0 && (
        <ReferenceList title={t(($) => $.references.discardBreaks)} references={dangling} />
      )
    );
  }

  // A rename rewrites the draft's own references. An object store keeps the original for
  // the published site and the other drafts, and for a mention in plain text as well.
  const own = references.filter((reference) => reference.own);
  const updated = own.filter((reference) => reference.declared);
  const keepsOriginal = isMedia(target) && !isTransactionalMedia(target.library);
  const broken = keepsOriginal ? [] : own.filter((reference) => !reference.declared);

  return (
    <>
      {updated.length > 0 && (
        <ReferenceList title={t(($) => $.references.renameUpdates)} references={updated} />
      )}
      {broken.length > 0 && (
        <ReferenceList title={t(($) => $.references.renameBreaks)} references={broken} />
      )}
    </>
  );
}

/** Confirms deleting the target of `check`, open while it has one and refused while references block it. */
export function ReferenceConfirmDialog<T extends Target>({
  check,
  isPending,
  onConfirm,
  onCancel,
}: {
  check: ReferenceCheck<T>;
  isPending: boolean;
  onConfirm: (target: T, revisions: Record<string, string>) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  // The last check, so the dialog keeps its content while it closes.
  const shown = useRetained(check.target && check) ?? check;
  const { target } = shown;
  const media = target && isMedia(target);
  const { data: entries } = useEntries(target && !media ? target.collection : "");
  const name = target && !media && entries?.find(({ id }) => id === target.id)?.title;
  const title = media ? t(($) => $.media.deleteFile) : t(($) => $.entry.deleteEntry);
  const message = media
    ? t(($) => $.media.deleteFileMessage, { name: basename(target.path) })
    : t(($) => $.entry.deleteEntryMessage, {
        id: name && target ? `${name} (${target.id})` : (target?.id ?? ""),
      });

  return (
    <ConfirmDialog
      open={check.target !== null}
      title={title}
      description={
        <div className="grid gap-2">
          <p>{message}</p>
          {media && !isTransactionalMedia(target.library) && <p>{t(($) => $.media.deleteLive)}</p>}
          <ReferenceSummary check={shown} />
        </div>
      }
      confirmLabel={t(($) => $.common.delete)}
      pendingLabel={t(($) => $.common.deleting)}
      isPending={isPending}
      variant="destructive"
      disabled={!check.ready}
      onConfirm={() => {
        if (target && shown.scan) onConfirm(target, shown.scan.revisions);
      }}
      onCancel={onCancel}
    />
  );
}
