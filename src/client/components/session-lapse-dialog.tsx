import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/client/components/ui/alert-dialog";
import { isLapsed, subscribeLapse } from "@/client/lib/reauth";
import { apiUrl, returningTo } from "@/client/lib/routes";
import { API_LOGIN, SIGNED_IN_PARAM } from "@/shared/auth";

/** The CMS's sign-in, returning to the admin marked as one started from another tab. */
function signInAgainUrl(): string {
  const admin = new URL(apiUrl("/"));

  admin.searchParams.set(SIGNED_IN_PARAM, "");

  return returningTo(apiUrl(API_LOGIN), admin);
}

/**
 * Asks the editor to sign in again once a session lapsed with the tab open.
 * The page stays as it is, and the requests that found out are sent again once
 * the other tab reports the sign-in (see `reauth.ts`).
 */
export function SessionLapseDialog() {
  const { t } = useTranslation();
  const lapsed = useSyncExternalStore(subscribeLapse, isLapsed);

  return (
    <AlertDialog open={lapsed}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(($) => $.session.lapsedTitle)}</AlertDialogTitle>
          <AlertDialogDescription>{t(($) => $.session.lapsedDescription)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              window.open(signInAgainUrl(), "_blank", "noopener");
            }}
          >
            {t(($) => $.session.signInAgain)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
