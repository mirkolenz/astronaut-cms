import { useMemo } from "react";
import type { EntryMeta } from "@/shared/types";
import { type ContentI18n, joinLocale, localeOf, splitLocale, translationsOf } from "@/shared/i18n";
import { config } from "@/client/lib/config";

export interface CollectionI18n extends ContentI18n {
  /** Every entry id, prepared once so translations can be paired per row. */
  ids: ReadonlySet<string>;
  translations: (slug: string) => ReturnType<typeof translationsOf>;
}

/** The content languages of a localized collection, null for any other. */
export const collectionI18n = (collection: string): ContentI18n | null =>
  config.collections[collection]?.i18n ?? null;

/** The languages of a localized collection with its entry ids, null for any other or while they load. */
export function useCollectionI18n(
  collection: string,
  entries: EntryMeta[] | undefined,
): CollectionI18n | null {
  return useMemo(() => {
    const i18n = collectionI18n(collection);

    if (!i18n || !entries) return null;

    const ids = new Set(entries.map((e) => e.id));
    const fixed = config.collections[collection]?.fixedEntries;

    return {
      ...i18n,
      ids,
      translations: (slug: string) =>
        translationsOf(ids, slug, i18n.locales).filter(
          ({ id }) => !fixed || fixed.some((entry) => entry.id === id),
        ),
    };
  }, [collection, entries]);
}

interface BrowseLocation {
  /** Locale being browsed, or null when the collection is not localized. */
  activeLocale: string | null;
  /** Folder below the locale. */
  subDir: string;
  /** Folder to list, locale included. */
  browseDir: string;
}

/**
 * Decodes a collection's `dir` search param, which carries the locale as its
 * first segment. The language is simply the outermost folder, so folder links,
 * breadcrumbs and the browsed path stay one value. An empty `dir` means the root
 * of the default locale. Shared by the listing and the breadcrumb trail so both
 * read the param the same way.
 */
export function browseLocation(i18n: ContentI18n | null, dir: string): BrowseLocation {
  const { locale, slug } = splitLocale(dir, i18n?.locales ?? []);
  const activeLocale = i18n ? (locale ?? i18n.defaultLocale) : null;

  return {
    activeLocale,
    subDir: slug,
    browseDir: activeLocale ? joinLocale(activeLocale, slug) : dir,
  };
}

/** How many entries a locale holds, across all of its subfolders. */
export const countIn = (i18n: CollectionI18n, locale: string): number =>
  i18n.ids
    .values()
    .filter((id) => localeOf(id, i18n.locales) === locale)
    .reduce((count) => count + 1, 0);
