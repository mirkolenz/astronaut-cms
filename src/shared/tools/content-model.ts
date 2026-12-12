/**
 * The content model as something to read rather than something to infer.
 *
 * The in-app assistant is handed it in its system prompt. An agent arriving over
 * WebMCP has no prompt of ours at all, so it gets the same answer from a tool,
 * built here, once, so the two can never describe different sites.
 */
import { collectionFormats, singletonIds, type EntryFormat } from "@/shared/types";
import { describeMediaRef } from "@/shared/media";
import { collectionLabel } from "@/shared/labels";
import { componentOverview, type ComponentOverview } from "@/shared/tools/components";
import type { ToolConfig } from "@/shared/tools/types";

interface ContentModel {
  /**
   * `reorderable` marks a collection sorted by file order, the only one
   * reorderEntries changes. `localized` marks one whose every entry id starts
   * with a language of `i18n`. `singleton` names the entries of a collection that
   * can neither gain nor rename one: its only entry, or one per language for a
   * localized singleton, the default language's first, which cannot be deleted.
   * It is empty for any other collection. `source` marks a collection that is
   * one file in a format of the site's own, read and written whole with
   * readSource, writeSource and editSource rather than as entries.
   */
  collections: Record<
    string,
    {
      label: string;
      description: string | null;
      type: string;
      formats: EntryFormat[];
      reorderable: boolean;
      localized: boolean;
      singleton: string[];
      source: boolean;
    }
  >;
  /** How an image or file field spells a reference to the media library. */
  mediaReferences: string;
  /** The site's content languages, or null when it is single-language. */
  i18n: { locales: string[]; defaultLocale: string } | null;
  /** The components an MDX body may use, a child set nested under the one parent that takes it. */
  components: Record<string, ComponentOverview>;
}

export function contentModel(config: ToolConfig): ContentModel {
  return {
    collections: Object.fromEntries(
      Object.entries(config.collections).map(([name, col]) => [
        name,
        {
          label: collectionLabel(col),
          description: col.description ?? null,
          type: col.type,
          formats: col.loaderType === "source" ? [] : collectionFormats(col),
          reorderable: col.sort.by === "file",
          localized: col.i18n !== null,
          singleton: singletonIds(col),
          source: col.loaderType === "source",
        },
      ]),
    ),
    mediaReferences: describeMediaRef(config.media),
    i18n: config.contentI18n,
    components: componentOverview(config.components),
  };
}
