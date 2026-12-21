import { useMatch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { EntryPreviewLink } from "@/client/components/changes/entry-link";
import { useDeployment } from "@/client/queries/use-entries";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { Spinner } from "@/client/components/ui/spinner";
import { Button, buttonVariants } from "@/client/components/ui/button";
import { ExternalLink } from "@/client/components/external-link";
import type { DeploymentTarget } from "@/shared/types";

export function DeploymentButton({ target }: { target: DeploymentTarget }) {
  const { t } = useTranslation();
  const entry = useMatch({ from: "/collections/$collection/$", shouldThrow: false });
  const { url, phase, details, retry } = useDeployment(target);
  const build = useOperation("buildBranch");
  const run = useRunMutation();
  const draft = target === "preview";

  // The publish bar links the website itself, so only a preview gets a link here.
  if (!url || (!draft && phase === "success")) return null;

  if (phase === "success") {
    return entry ? (
      <EntryPreviewLink
        base={url}
        collection={entry.params.collection}
        entryId={entry.params._splat ?? ""}
        fallback
      />
    ) : (
      <ExternalLink href={url} className={buttonVariants({ variant: "outline", size: "sm" })}>
        {t(($) => $.publish.preview)}
      </ExternalLink>
    );
  }

  if (phase === "checking") return <Spinner aria-label={t(($) => $.editors.loading)} />;

  if (build.isPending || phase === "pending" || phase === "queued") {
    return (
      <span role="status" className="flex items-center gap-2 text-sm">
        <Spinner />
        {draft ? t(($) => $.publish.previewBuilding) : t(($) => $.publish.siteDeploying)}
      </span>
    );
  }

  const failed = phase === "failure";
  const idle = phase === "idle";
  const canBuild = draft && (idle || failed || phase === "unknown");

  return (
    <>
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
          {idle ? t(($) => $.publish.buildPreview) : t(($) => $.publish.retry)}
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
