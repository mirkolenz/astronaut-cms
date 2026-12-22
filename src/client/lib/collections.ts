import { BarChart3, FileCode, FileText, NotebookPen } from "lucide-react";
import { basename } from "pathe";
import { notFound, useParams } from "@tanstack/react-router";
import { collectionIcons } from "virtual:astronaut-cms/user-config";
import { joinLocale, localeOf, splitLocale } from "@/shared/i18n";
import { describeReference, type Reference } from "@/shared/references";
import { singletonEntry } from "@/shared/types";
import { collectionSlug } from "@/shared/url";
import config from "@/client/lib/config";
import type { ComponentIcon } from "@/config";
import { collectionLabel as labelOf, toLabel } from "@/shared/labels";

/** What the admin calls a collection, as agents are told it too. */
export function collectionLabel(name: string): string {
  return labelOf(config.collections[name] ?? { name });
}

/** {@link describeReference} with the collection as the admin calls it. */
export const referenceLabel = (reference: Reference): string =>
  describeReference({ ...reference, collection: collectionLabel(reference.collection) });

type CollectionKind = "file" | "source" | "content" | "data";

/**
 * What kind of collection it is: all entries in one file, one file edited as
 * text, or content or data in a file each.
 */
export function collectionKind(name: string): CollectionKind {
  const col = config.collections[name];

  return col?.loaderType === "file" || col?.loaderType === "source"
    ? col.loaderType
    : (col?.type ?? "data");
}

const ICONS: Record<CollectionKind, ComponentIcon> = {
  file: FileText,
  source: FileCode,
  content: NotebookPen,
  data: BarChart3,
};

export function collectionDescription(name: string): string | undefined {
  return config.collections[name]?.description;
}

/** A collection's own icon, or one for the kind of collection it is. */
export function collectionIcon(name: string): ComponentIcon {
  return collectionIcons[name] ?? ICONS[collectionKind(name)];
}

/** The entry the page edits, which for a singleton's default language is at its collection's own URL. */
export function useEditedEntry(): { collection: string; entry: string } | undefined {
  const { collection, entry } = useParams({ strict: false });
  const id = entry ?? (collection && singletonEntry(config.collections[collection])?.id);

  return collection && id ? { collection, entry: id } : undefined;
}

/** The collection a URL names by its {@link collectionSlug}, else a page that does not exist rather than a failed request. */
export function collectionAt(slug: string): string {
  const name = Object.keys(config.collections).find((name) => collectionSlug(name) === slug);

  if (name === undefined) throw notFound();

  return name;
}

/** Whether a collection is a singleton, whose entries the admin edits in its place. */
export function isSingleton(name: string): boolean {
  return Boolean(singletonEntry(config.collections[name]));
}

/**
 * Where an entry is below its collection in the admin's URLs: its id, but for
 * a singleton, which the collection names already, its language unless that is
 * the default one, so that one is at the collection's own URL.
 */
export function entryPath(collection: string, id: string): string {
  const col = config.collections[collection];

  if (!singletonEntry(col)) return id;

  const locale = col?.i18n && localeOf(id, col.i18n.locales);

  return locale && locale !== col?.i18n?.defaultLocale ? locale : "";
}

/** The entry at a path below its collection, as {@link entryPath} puts it there. */
export function entryAt(collection: string, path: string): string {
  const col = config.collections[collection];
  const singleton = singletonEntry(col);

  if (!singleton) return path;

  return path
    ? joinLocale(path, splitLocale(singleton.id, col?.i18n?.locales ?? []).slug)
    : singleton.id;
}

export function entryLabel(id: string, title?: string): string {
  return title ?? toLabel(basename(id));
}

export function matchesEntry(entry: { id: string; title?: string }, search: string): boolean {
  const term = search.trim().toLocaleLowerCase();

  return [entry.id, entry.title, toLabel(entry.id)].some((value) =>
    value?.toLocaleLowerCase().includes(term),
  );
}
