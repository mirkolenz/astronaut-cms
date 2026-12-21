import { getToolName } from "ai";
import i18n, { type SelectorParam, type TFunction } from "i18next";
import type { CmsToolUIPart } from "@/client/lib/ai/messages";
import { isRefusal, type EntryToolKind } from "@/shared/tools/types";
import { isRecord } from "@/shared/field-schema";
import { cmsToolCatalog } from "@/client/lib/tools";
import type en from "@/client/i18n/locales/en";

interface ToolSummary {
  /** One line naming the change, in the vocabulary of the content model. */
  description: string;
  /** Entry the change is about, when the admin can link to it. */
  collection?: string;
  entryId?: string;
}

type Message = SelectorParam;

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const ENTRY_WRITES: Record<EntryToolKind, Message> = {
  write: ($) => $.ai.tools.wrote,
  edit: ($) => $.ai.tools.edited,
};

type ToolTitle = keyof typeof en.ai.toolTitles;

const isTitled = (name: string): name is ToolTitle => i18n.exists(`ai.toolTitles.${name}`);

/** What a tool does, for a call that has no summary of its own, in the catalog's words where it has no translation. */
export function toolTitle(name: string, t: TFunction): string {
  const tool = cmsToolCatalog[name];

  if (tool?.entry) {
    const { kind, collection } = tool.entry;

    return t(($) => $.ai.entryToolTitles[kind], { collection });
  }

  return isTitled(name) ? t(($) => $.ai.toolTitles[name]) : (tool?.title ?? name);
}

/**
 * Turns a completed write tool call into the sentence a content editor would use
 * for it. Returns null for a read-only call, a call still streaming its input,
 * and a call the validation refused: none of those changed anything, so none of
 * them should read as a change in the conversation.
 */
export function describeToolCall(part: CmsToolUIPart, t: TFunction): ToolSummary | null {
  if (part.state !== "output-available" || isRefusal(part.output)) return null;

  const name = getToolName(part);
  const input = isRecord(part.input) ? part.input : {};
  const arg = (key: string) => text(input[key]);
  const id = arg("id");
  const collection = arg("collection");
  const entry = cmsToolCatalog[name]?.entry;

  if (entry && id) {
    return {
      description: t(ENTRY_WRITES[entry.kind], { collection: entry.collection, id }),
      collection: entry.collection,
      entryId: id,
    };
  }

  // Both id-to-id tools read the same way and land the user on the new entry.
  const copied = (message: Message): ToolSummary | null => {
    const newId = arg("newId");

    return collection && id && newId
      ? { description: t(message, { collection, id, newId }), collection, entryId: newId }
      : null;
  };

  switch (name) {
    case "deleteEntry":
      return collection && id
        ? { description: t(($) => $.ai.tools.deletedEntry, { collection, id }) }
        : null;

    case "renameEntry":
      return copied(($) => $.ai.tools.renamedEntry);

    case "duplicateEntry":
      return copied(($) => $.ai.tools.duplicatedEntry);

    case "reorderEntries":
      return collection ? { description: t(($) => $.ai.tools.reordered, { collection }) } : null;

    case "writeSource":
    case "editSource":
      return collection ? { description: t(($) => $.ai.tools.editedSource, { collection }) } : null;

    case "renameMedia": {
      const oldPath = arg("oldPath");
      const newPath = arg("newPath");

      return oldPath && newPath
        ? { description: t(($) => $.ai.tools.renamedMedia, { oldPath, newPath }) }
        : null;
    }

    case "deleteMedia": {
      const path = arg("path");

      return path ? { description: t(($) => $.ai.tools.deletedMedia, { path }) } : null;
    }

    default:
      return null;
  }
}
