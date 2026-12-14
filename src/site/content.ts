/**
 * Reading content in the site the way the admin edits it: entry order, and the
 * language of localized collections and fields, and the keys incremental
 * builds skip unchanged pages by, which follow references the way the admin
 * reads them off the schemas.
 *
 * Entry order is the same the admin shows. Astro's content store
 * returns a collection sorted by id and keeps no trace of the order a `file()`
 * collection's file holds, so a collection with a `sort` option is ordered here,
 * from what the integration read off the content.
 */
import { type CollectionEntry, type CollectionKey, getEntry } from "astro:content";
import { contentI18n, fileOrder, references, sorts } from "virtual:astronaut-cms/content";
import { entryReferences } from "@/shared/entry-references";
import { type ContentI18n, joinLocale, splitLocale } from "@/shared/i18n";
import { DEFAULT_SORT, orderEntries } from "@/shared/types";
import { sha256 } from "@/shared/digest";

/** What ordering reads off an entry of astro's `getCollection`. */
interface SortableEntry {
  id: string;
  collection: string;
  data: Readonly<Record<string, unknown>>;
}

/**
 * The entries of one collection, in the order its `sort` option names.
 *
 * @example
 * const events = sortEntries(await getCollection("events"));
 */
export function sortEntries<E extends SortableEntry>(entries: readonly E[]): E[] {
  const collection = entries[0]?.collection ?? "";

  // An entry the file does not hold yet, which a dev server can briefly see, sorts last.
  return orderEntries(
    entries,
    sorts[collection] ?? DEFAULT_SORT,
    (entry, field) => entry.data[field],
    fileOrder[collection],
  );
}

/**
 * What a page reads: an entry of astro's `getCollection` or `getEntry`, or a
 * reference naming one, such as `{ collection: "settings", id: "site" }`,
 * which {@link cacheKey} loads itself.
 */
export interface Dependency {
  collection: CollectionKey;
  id: string;
  data?: unknown;
  body?: string;
  digest?: number | string;
}

/**
 * A `cacheKey` for `getStaticPaths` that changes whenever one of `dependencies`
 * or an entry they reference changes, so an incremental build re-renders a page
 * exactly when its content did. Astro tracks a page's code itself but its
 * content only through this key. References are followed along the collection
 * schemas, so pass only what a page reads besides, such as a singleton its
 * layout shows. An absent entry is keyed as absent.
 *
 * @example
 * cacheKey: await cacheKey(post, { collection: "settings", id: "site" }),
 */
export async function cacheKey(
  ...dependencies: readonly (Dependency | undefined)[]
): Promise<string> {
  const keys = new Map<string, unknown>();

  await Promise.all(
    dependencies.flatMap((dependency) => (dependency ? [collectKeys(dependency, keys)] : [])),
  );

  // Sorted, since references resolve in no fixed order.
  return sha256(JSON.stringify([...keys].toSorted(([a], [b]) => (a < b ? -1 : 1))));
}

// Keys `dependency` and every entry it reaches through references, each once.
async function collectKeys(dependency: Dependency, keys: Map<string, unknown>): Promise<void> {
  const name = JSON.stringify([dependency.collection, dependency.id]);

  if (keys.has(name)) return;

  keys.set(name, null);

  const entry: Dependency | undefined =
    "data" in dependency ? dependency : await getEntry(dependency.collection, dependency.id);

  if (!entry) return;

  // A `file()` loader sets no digest, so its entries are keyed by their content.
  keys.set(name, entry.digest ?? [entry.data, entry.body]);

  const schema = references[entry.collection];

  if (!schema) return;

  await Promise.all(entryReferences(schema, entry.data).map((ref) => collectKeys(ref, keys)));
}

/** An entry of a localized collection as one language shows it. */
export interface LocalizedEntry<E> {
  entry: E;
  /** The id without its language, shared by every translation. */
  slug: string;
  /** Whether the entry is the default language's, standing in for a missing translation. */
  isFallback: boolean;
}

function languages(): ContentI18n {
  if (!contentI18n) {
    throw new Error(
      "astronaut-cms: localized content needs content languages, set `i18n` in astro.config.",
    );
  }

  return contentI18n;
}

/**
 * The entries of a localized collection in `locale`, each slug once: its own
 * translation, or else the default language's, flagged as a fallback.
 *
 * @example
 * const posts = localizeEntries(await getCollection("posts"), Astro.currentLocale);
 */
export function localizeEntries<E extends { id: string }>(
  entries: readonly E[],
  locale: string,
): LocalizedEntry<E>[] {
  const { locales, defaultLocale } = languages();
  const bySlug = new Map<string, LocalizedEntry<E>>();

  for (const entry of entries) {
    const { locale: own, slug } = splitLocale(entry.id, locales);

    if (own === locale) bySlug.set(slug, { entry, slug, isFallback: false });
    else if (own === defaultLocale && !bySlug.has(slug))
      bySlug.set(slug, { entry, slug, isFallback: true });
  }

  return [...bySlug.values()];
}

/**
 * One entry of a localized collection in `locale`, or the default language's
 * when it has no translation, such as the texts of a localized singleton.
 *
 * @example
 * const texts = await getLocalizedEntry("texts", "site", Astro.currentLocale);
 */
export async function getLocalizedEntry<C extends CollectionKey>(
  collection: C,
  slug: string,
  locale: string,
): Promise<LocalizedEntry<CollectionEntry<C>> | undefined> {
  const { defaultLocale } = languages();
  const own = await getEntry(collection, joinLocale(locale, slug));
  const entry = own ?? (await getEntry(collection, joinLocale(defaultLocale, slug)));

  return entry && { entry, slug, isFallback: !own };
}

/**
 * The value of a `localized()` field in `locale`, or the default language's,
 * which the build guarantees.
 *
 * @example
 * const title = pickLocale(settings.data.imagefilm.title, Astro.currentLocale);
 */
export function pickLocale<T>(value: Partial<Record<string, T>>, locale: string): T {
  return resolveLocale(value, locale).value;
}

/** The localized value and the language it came from. */
export function resolveLocale<T>(
  value: Partial<Record<string, T>>,
  locale: string,
): { value: T; locale: string; isFallback: boolean } {
  const { defaultLocale } = languages();
  const source = Object.hasOwn(value, locale) && value[locale] != null ? locale : defaultLocale;
  const picked = value[source];

  if (picked === undefined) {
    throw new Error(
      `astronaut-cms: a localized value has neither "${locale}" nor "${defaultLocale}".`,
    );
  }

  return { value: picked, locale: source, isFallback: source !== locale };
}
