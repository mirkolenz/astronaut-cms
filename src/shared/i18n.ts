/**
 * The one place the localized-entry convention lives: a localized collection stores every entry under
 * a leading locale segment (`en/about`, `de/about`), the rest of the id being shared across translations.
 */

/** The site's content languages, mirrored from `astro.config`'s own `i18n`. */
export interface ContentI18n {
  locales: string[];
  defaultLocale: string;
}

interface LocalizedId {
  /** Leading locale segment, or `null` when the id carries none. */
  locale: string | null;
  /** The id without its locale segment, stable across translations. */
  slug: string;
}

/** The locale a path sits directly under, or `null` when it sits under none. */
export function localeOf(path: string, locales: string[]): string | null {
  const slash = path.indexOf("/");
  const head = slash === -1 ? path : path.slice(0, slash);

  return locales.includes(head) ? head : null;
}

export function splitLocale(id: string, locales: string[]): LocalizedId {
  const locale = localeOf(id, locales);

  return locale ? { locale, slug: id.slice(locale.length + 1) } : { locale: null, slug: id };
}

export function joinLocale(locale: string, slug: string): string {
  return slug ? `${locale}/${slug}` : locale;
}

export interface Translation {
  locale: string;
  /** Id the translation has (or would have, when `exists` is false). */
  id: string;
  exists: boolean;
}

/** Every locale's counterpart of `slug`, with missing translations flagged, from a prepared set of the ids. */
export function translationsOf(
  ids: ReadonlySet<string>,
  slug: string,
  locales: string[],
): Translation[] {
  return locales.map((locale) => {
    const id = joinLocale(locale, slug);

    return { locale, id, exists: ids.has(id) };
  });
}

const labels = new Map<string, string>();

/**
 * Endonym for a locale ("Deutsch" for `de`), falling back to the raw code for a tag the runtime cannot name.
 * Cached for the session, since constructing an `Intl.DisplayNames` costs far more than the lookup.
 */
export function localeLabel(locale: string): string {
  let label = labels.get(locale);

  if (label === undefined) {
    try {
      label = new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale;
    } catch {
      label = locale;
    }

    labels.set(locale, label);
  }

  return label;
}
