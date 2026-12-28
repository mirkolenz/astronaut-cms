import i18n from "i18next";
import { toast } from "@/client/components/ui/toast";
import { ANSWER_HEADER, SIGNED_OUT, VERSION } from "@/shared/auth";

let notified = false;

/** Offers to reload, once, when the server answers from another version than this admin's. */
export function checkVersion({ headers }: Response): void {
  const answer = headers.get(ANSWER_HEADER);

  if (notified || !answer || answer === SIGNED_OUT || answer === VERSION) return;

  notified = true;
  toast.add({
    type: "info",
    title: i18n.t(($) => $.layout.updated),
    timeout: 0,
    actionProps: {
      children: i18n.t(($) => $.layout.reload),
      onClick: () => window.location.reload(),
    },
  });
}
