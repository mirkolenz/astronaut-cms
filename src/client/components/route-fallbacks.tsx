import type { ErrorComponentProps } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ErrorBanner } from "@/client/components/error-banner";
import { errorMessage } from "@/shared/errors";

/** A failure of a route, such as of one of its queries, in place of its page until the path changes. */
export function RouteError({ error }: ErrorComponentProps) {
  const { t } = useTranslation();

  return (
    <ErrorBanner title={t(($) => $.errors.pageFailed)}>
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
