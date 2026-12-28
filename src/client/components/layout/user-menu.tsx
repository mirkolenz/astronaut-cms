import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CircleUser } from "lucide-react";
import { errorMessage } from "@/shared/errors";
import { LICENSES_PATH } from "@/shared/auth";
import { localeLabel } from "@/shared/i18n";
import { setUiLocale, uiLocales } from "@/client/i18n";
import { signOut } from "@/client/lib/api";
import { currentEditor } from "@/client/lib/reauth";
import { fileUrl } from "@/client/lib/routes";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { ExternalLink } from "@/client/components/external-link";
import { toastError } from "@/client/components/toast";
import { Button } from "@/client/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";

/** Who is signed in, with what concerns the editor rather than the site. */
export function UserMenu() {
  const { t, i18n } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const leave = useMutation({
    mutationFn: signOut,
    // Offline it fails at once, rather than running later when nobody expects it.
    networkMode: "always",
    onError: (error) =>
      toastError(t(($) => $.session.signOutFailed, { reason: errorMessage(error) })),
  });
  const login = currentEditor()?.login ?? "";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              aria-label={t(($) => $.session.signedInAs, { login })}
            />
          }
        >
          <CircleUser />
          <span className="max-w-40 truncate @max-md:max-w-24" title={login}>
            {login}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/* Unrelated to the site's content languages. */}
          <DropdownMenuRadioGroup value={i18n.language} onValueChange={setUiLocale}>
            <DropdownMenuLabel>{t(($) => $.i18n.language)}</DropdownMenuLabel>
            {uiLocales.map((locale) => (
              <DropdownMenuRadioItem key={locale} value={locale} closeOnClick>
                {localeLabel(locale)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem render={<ExternalLink href={fileUrl(LICENSES_PATH)} />}>
            {t(($) => $.layout.licenses)}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setConfirming(true)}>
            {t(($) => $.common.signOut)}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirming}
        title={t(($) => $.common.signOut)}
        description={t(($) => $.session.signOutUnsaved)}
        confirmLabel={t(($) => $.common.signOut)}
        isPending={leave.isPending}
        onConfirm={() => leave.mutate()}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
