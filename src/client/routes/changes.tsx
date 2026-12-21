import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { changesQuery, useChanges } from "@/client/queries/use-entries";
import { preload } from "@/client/lib/query-client";
import { ChangeList } from "@/client/components/changes/change-list";
import { ErrorBanner } from "@/client/components/error-banner";
import { ListSkeleton } from "@/client/components/list-skeleton";
import { PageHeader } from "@/client/components/page-header";

export const Route = createFileRoute("/changes")({
  loader: () => preload(changesQuery),
  pendingComponent: ListSkeleton,
  component: ChangesPage,
});

// Review screen for the pending changeset: what the assistant (or anyone else)
// has written since the last publish, file by file. Publishing and discarding
// it is the publish bar's, which stays below this page as below every other.
function ChangesPage() {
  const { t } = useTranslation();
  const { data, error, refetch } = useChanges();

  const failure = error && (
    <ErrorBanner className="mb-4">
      {t(($) => $.changes.failedLoad)}
      <button className="underline" onClick={() => void refetch()}>
        {t(($) => $.common.retry)}
      </button>
    </ErrorBanner>
  );

  // Only changes that never loaded are replaced by the failure, a failed refetch keeps them.
  if (!data) return failure || <ListSkeleton />;

  return (
    <div className="-m-1 min-h-0 flex-1 overflow-y-auto p-1">
      <PageHeader title={t(($) => $.changes.title)} />
      {failure}
      <ChangeList {...data} />
    </div>
  );
}
