import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { EntryPreviewLink } from "@/client/components/changes/entry-link";
import { isBuilding, useChanges, useDeployment } from "@/client/queries/use-entries";
import { describeChange } from "@/client/lib/changes";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { Spinner } from "@/client/components/ui/spinner";
import { Button, buttonVariants } from "@/client/components/ui/button";
import { ExternalLink } from "@/client/components/external-link";
import type { DeploymentTarget } from "@/shared/types";
import { useEditedEntry } from "@/client/lib/collections";

const LINK_BUTTON = cn(buttonVariants({ variant: "outline", size: "sm" }));

export function DeploymentButton({ target }: { target: DeploymentTarget }) {
  const { t } = useTranslation();
  const entry = useEditedEntry();
  const { url, phase, earlier, details, retry } = useDeployment(target);
  const { data } = useChanges();
  const build = useOperation("buildBranch");
  const run = useRunMutation();
  const draft = target === "preview";

  // The publish bar links the website itself, so only a preview gets a link here.
  if (!url || (!draft && phase === "success")) return null;

  // An earlier build may lack the page of an entry the draft added or renamed.
  const isNew = data?.changes
    .map(describeChange)
    .some(
      ({ kind, collection, entryId }) =>
        (kind === "added" || kind === "renamed") &&
        collection === entry?.collection &&
        entryId === entry?.entry,
    );
  const link = (label?: string) => (
    <EntryPreviewLink
      base={url}
      collection={entry?.collection}
      entryId={label && isNew ? undefined : entry?.entry}
      fallback
      className={LINK_BUTTON}
      label={label}
    />
  );
  const building = (
    <span role="status" className="flex items-center gap-2 text-sm">
      <Spinner />
      {draft ? t(($) => $.publish.previewBuilding) : t(($) => $.publish.siteDeploying)}
    </span>
  );

  if (phase === "success") return link();

  if (phase === "checking") return <Spinner aria-label={t(($) => $.editors.loading)} />;

  if (build.isPending || isBuilding(phase)) return building;

  const failed = phase === "failure";
  const idle = phase === "idle";
  const canBuild = draft && (idle || failed || phase === "unknown");
  const previous = isBuilding(earlier)
    ? building
    : earlier === "success" && link(t(($) => $.publish.earlierPreview));

  return (
    <>
      {previous}
      {!idle && (
        <span role="status" className="text-sm">
          {failed
            ? draft
              ? t(($) => $.publish.previewFailed)
              : t(($) => $.publish.siteFailed)
            : t(($) => $.publish.unverified)}
        </span>
      )}
      {failed && details && (
        <ExternalLink className="text-sm underline" href={details}>
          {t(($) => $.publish.details)}
        </ExternalLink>
      )}
      {canBuild && (
        <Button variant="outline" size="sm" onClick={() => run(build, { retry: !idle })}>
          {previous
            ? t(($) => $.publish.updatePreview)
            : idle
              ? t(($) => $.publish.buildPreview)
              : t(($) => $.publish.retry)}
        </Button>
      )}
      {(!canBuild || phase === "unknown") && (
        <Button variant="outline" size="sm" onClick={retry}>
          {t(($) => $.publish.check)}
        </Button>
      )}
    </>
  );
}
