import { BarChart3, FileCode, FileText, NotebookPen } from "lucide-react";
import i18n from "i18next";
import { collectionIcons } from "virtual:astronaut-cms/user-config";
import { singletonEntry } from "@/shared/types";
import config from "@/client/lib/config";
import type { ComponentIcon } from "@/config";
import { collectionLabel as labelOf } from "@/shared/labels";

/** What the admin calls a collection, as agents are told it too. */
export function collectionLabel(name: string): string {
  return labelOf(config.collections[name] ?? { name });
}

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

const DESCRIPTIONS = {
  file: "fileCollection",
  source: "sourceCollection",
  content: "contentCollection",
  data: "dataCollection",
} as const;

const ICONS: Record<CollectionKind, ComponentIcon> = {
  file: FileText,
  source: FileCode,
  content: NotebookPen,
  data: BarChart3,
};

/** What a collection is for, or else what kind of collection it is. */
export function collectionDescription(name: string): string {
  return (
    config.collections[name]?.description ??
    i18n.t(($) => $.collection[DESCRIPTIONS[collectionKind(name)]])
  );
}

/** A collection's own icon, or one for the kind of collection it is. */
export function collectionIcon(name: string): ComponentIcon {
  return collectionIcons[name] ?? ICONS[collectionKind(name)];
}

/** Whether a collection is a singleton, whose entries the admin edits in its place. */
export function isSingleton(name: string): boolean {
  return Boolean(singletonEntry(config.collections[name]));
}
