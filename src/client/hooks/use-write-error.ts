import { useTranslation } from "react-i18next";
import { ContentValidationError, formatDiagnostic, type Diagnostic } from "@/shared/diagnostics";
import { errorCode, errorMessage } from "@/shared/errors";
import { contactName } from "@/client/lib/errors";

/** Places validation errors on the form and returns the ones left for the toast. */
export type ShowValidation = (issues: readonly Diagnostic[]) => readonly Diagnostic[];

/** What a write puts at a path, which names what already took it or moved under it. */
export type WriteSubject = "entry" | "media" | "source";

/**
 * How a failed write reads to the editor, in the admin's words for the failures they can act on
 * (stale reads, merge conflicts, taken paths, provider rules), else in the server's, which are already specific.
 */
export function useWriteError(subject: WriteSubject = "media") {
  const { t } = useTranslation();

  return (error: unknown, onValidation?: ShowValidation) => {
    if (error instanceof ContentValidationError) {
      const remaining = onValidation?.(error.diagnostics) ?? error.diagnostics;
      const problems = remaining.map(formatDiagnostic).join(" ");

      return problems
        ? t(($) => $.editors.invalid.rest, { problems })
        : t(($) => $.editors.invalid.summary);
    }

    const contact = contactName();

    switch (errorCode(error)) {
      case "pending":
        return t(($) => $.errors.pending);
      case "awaitingApproval":
        return t(($) => $.errors.awaitingApproval, { contact });
      case "outdated":
        return t(($) => $.errors.outdated);
      case "blocked":
        return t(($) => $.errors.blocked, { contact });
      case "occupied":
        return subject === "entry" ? t(($) => $.entry.occupied) : t(($) => $.media.occupied);
      case "mergeConflict":
        return t(($) => $.publish.mergeConflict);
      case "staleVersion":
        return subject === "source" ? t(($) => $.source.staleWrite) : t(($) => $.entry.staleWrite);
      case "staleChangeset":
        return t(($) => $.publish.stale);
      case "staleReferences":
        return t(($) => $.references.stale);
      default:
        return errorMessage(error);
    }
  };
}
