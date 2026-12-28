import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { config } from "@/client/lib/config";
import { entryLink } from "@/client/lib/entry-tree";
import { localeLabel } from "@/shared/i18n";
import { entryPreviewLinks } from "@/client/lib/preview-url";
import { buttonVariants } from "@/client/components/ui/button";
import { ExternalLink } from "@/client/components/external-link";

const LINK_CLASS = buttonVariants({ variant: "link", size: "xs" });

/** Jumps to an entry's editor, from a change row or from a tool call in the chat. */
export function EntryLink({ collection, entryId }: { collection: string; entryId: string }) {
  const { t } = useTranslation();

  return (
    <Link {...entryLink(collection, entryId)} className={LINK_CLASS}>
      {t(($) => $.changes.openEntry)}
    </Link>
  );
}

/** Opens an entry's page on the preview at `base` where its collection names one, else `base` itself as the `fallback`. */
export function EntryPreviewLink({
  fallback = false,
  base,
  collection,
  entryId,
  className = LINK_CLASS,
  label,
}: {
  fallback?: boolean;
  base: string;
  collection?: string;
  entryId?: string;
  className?: string;
  label?: string;
}) {
  const { t } = useTranslation();
  const col = config.collections[collection ?? ""];

  const links =
    entryId && col?.preview
      ? entryPreviewLinks({
          base,
          path: col.preview,
          id: entryId,
          entryLocales: col.i18n?.locales,
          siteLocales: config.contentI18n?.locales,
        })
      : [];
  const previews = fallback && links.length === 0 ? [{ href: base, locale: null }] : links;

  return previews.map(({ href, locale }) => (
    <ExternalLink key={href} href={href} className={className}>
      {label ?? t(($) => $.publish.preview)}
      {locale && ` (${localeLabel(locale)})`}
    </ExternalLink>
  ));
}
