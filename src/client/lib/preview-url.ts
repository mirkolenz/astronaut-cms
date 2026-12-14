import { splitLocale } from "@/shared/i18n";
import { encodeKeyPath } from "@/shared/media";
import { joinUrl } from "@/shared/url";

function slugify(value: string): string {
  return (
    value
      .normalize("NFKD")
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.join("-") ?? ""
  );
}

export function buildPreviewUrl(pattern: string, branch: string): string {
  // Replacer functions, so a `$` in a branch name is not read as a replacement pattern.
  return pattern.replaceAll("{branch}", () => branch).replaceAll("{slug}", () => slugify(branch));
}

/** A translated file has one preview. A shared file may have one per language. */
export function entryPreviewLinks({
  base,
  path,
  id,
  entryLocales,
  siteLocales,
}: {
  base: string;
  path: string;
  id: string;
  entryLocales?: string[];
  siteLocales?: string[];
}) {
  const { locale, slug } = splitLocale(id, entryLocales ?? []);
  const languages =
    !entryLocales && path.includes("{locale}") && siteLocales ? siteLocales : [locale];

  if (path.includes("{locale}") && languages.some((language) => !language)) return [];

  return languages.map((language) => ({
    locale: languages.length > 1 ? language : null,
    href: joinUrl(
      base,
      path
        .replaceAll("{id}", () => encodeKeyPath(id))
        .replaceAll("{locale}", () => encodeURIComponent(language ?? ""))
        .replaceAll("{slug}", () => encodeKeyPath(slug)),
    ),
  }));
}
