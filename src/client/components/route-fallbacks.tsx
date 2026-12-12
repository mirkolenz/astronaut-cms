import { useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ErrorBanner } from "@/client/components/error-banner";
import { Button } from "@/client/components/ui/button";
import { errorMessage } from "@/shared/errors";

/**
 * A failure of a route, such as of one of its queries or its rendering, in place
 * of its page and inside the layout, until the path changes or it is tried again.
 */
export function RouteError({ error, reset }: ErrorComponentProps) {
  const { t } = useTranslation();
  const router = useRouter();

  return (
    <ErrorBanner
      title={t(($) => $.errors.pageFailed)}
      action={
        <Button
          size="sm"
          onClick={() => {
            reset();
            void router.invalidate();
          }}
        >
          {t(($) => $.errors.tryAgain)}
        </Button>
      }
    >
      {errorMessage(
        error,
        t(($) => $.errors.somethingWentWrong),
      )}
    </ErrorBanner>
  );
}

export function RouteNotFound() {
  const { t } = useTranslation();

  return (
    <ErrorBanner title={t(($) => $.errors.notFound)}>
      {t(($) => $.errors.notFoundMessage)}
    </ErrorBanner>
  );
}
