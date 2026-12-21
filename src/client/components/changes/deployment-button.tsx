import { useTranslation } from "react-i18next";
import { useDeployment } from "@/client/queries/use-entries";
import { useOperation } from "@/client/hooks/use-operation";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { Spinner } from "@/client/components/ui/spinner";
import { Button, buttonVariants } from "@/client/components/ui/button";
import type { Deployment, DeploymentTarget } from "@/shared/types";

const LABEL = {
  preview: {
    idle: "buildPreview",
    queued: "previewBuilding",
    pending: "previewBuilding",
    failure: "previewFailed",
    success: "preview",
    unknown: "preview",
  },
  production: {
    idle: "site",
    queued: "siteDeploying",
    pending: "siteDeploying",
    failure: "siteFailed",
    success: "site",
    unknown: "site",
  },
} as const satisfies Record<DeploymentTarget, Record<Deployment["state"], string>>;

/**
 * A deployment with how far its build has come: the draft branch's preview, or
 * the site once published. It links the deployment, or the build log once it
 * failed, and a preview nothing builds yet offers to build it.
 */
export function DeploymentButton({ target }: { target: DeploymentTarget }) {
  const { t } = useTranslation();
  const { url, deployment } = useDeployment(target);
  const build = useOperation("buildBranch");
  const run = useRunMutation();

  if (!url || !deployment) return null;

  const { state } = deployment;
  const label = t(($) => $.publish[LABEL[target][state]]);

  if (state === "idle") {
    return (
      <Button variant="outline" size="sm" onClick={() => run(build, {})} disabled={build.isPending}>
        {build.isPending && <Spinner />}
        {build.isPending ? t(($) => $.publish.buildingPreview) : label}
      </Button>
    );
  }

  return (
    <a
      href={deployment.url ?? url}
      target="_blank"
      rel="noopener noreferrer"
      className={buttonVariants({
        variant: state === "failure" ? "destructive" : "outline",
        size: "sm",
      })}
    >
      {(state === "pending" || state === "queued") && <Spinner />}
      {label}
    </a>
  );
}
