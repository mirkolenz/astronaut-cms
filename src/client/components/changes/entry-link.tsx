import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import config from "@/client/lib/config";
import { entryPreviewUrl } from "@/client/lib/preview-url";
import { Button } from "@/client/components/ui/button";

/** Jumps to an entry's editor, from a change row or from a tool call in the chat. */
export function EntryLink({ collection, entryId }: { collection: string; entryId: string }) {
  const { t } = useTranslation();

  return (
    <Button asChild variant="link" size="xs" className="shrink-0">
      <Link to="/collections/$collection/$entry" params={{ collection, entry: entryId }}>
        {t(($) => $.changes.openEntry)}
      </Link>
    </Button>
  );
}

/** Opens an entry's page on the preview at `base`, where its collection names one. */
export function EntryPreviewLink({
  base,
  collection,
  entryId,
}: {
  base: string;
  collection: string;
  entryId: string;
}) {
  const { t } = useTranslation();
  const path = config.collections[collection]?.preview;

  if (!path) return null;

  return (
    <Button asChild variant="link" size="xs" className="shrink-0">
      <a href={entryPreviewUrl(base, path, entryId)} target="_blank" rel="noopener noreferrer">
        {t(($) => $.publish.preview)}
      </a>
    </Button>
  );
}
