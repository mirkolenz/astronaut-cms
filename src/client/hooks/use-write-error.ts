import { useTranslation } from "react-i18next";
import { errorCode, errorMessage } from "@/shared/errors";

/** What a write puts at a path, which names what already took it. */
export type WriteSubject = "entry" | "media";

/**
 * How a failed write reads to the editor, in the admin's words for the failures they can act on
 * (stale reads, merge conflicts, taken paths), else in the server's, which are already specific.
 */
export function useWriteError(subject: WriteSubject = "media"): (error: unknown) => string {
  const { t } = useTranslation();

  return (error) => {
    switch (errorCode(error)) {
      case "occupied":
        return subject === "entry" ? t(($) => $.entry.occupied) : t(($) => $.media.occupied);
      case "mergeConflict":
        return t(($) => $.publish.mergeConflict);
      case "staleVersion":
        return t(($) => $.entry.staleWrite);
      case "staleChangeset":
        return t(($) => $.publish.stale);
      default:
        return errorMessage(error);
    }
  };
}
