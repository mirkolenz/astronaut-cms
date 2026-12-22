import { useTranslation } from "react-i18next";
import { ErrorBanner } from "@/client/components/error-banner";
import { Button } from "@/client/components/ui/button";

/** Why a listing of entries failed to load, in part or as a whole, with a retry. */
export function EntriesError({
  error,
  onRetry,
  className,
}: {
  error: Error;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useTranslation();

  return (
    <ErrorBanner
      className={className}
      action={
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t(($) => $.common.retry)}
        </Button>
      }
    >
      {t(($) => $.collection.failedLoad, { message: error.message })}
    </ErrorBanner>
  );
}
