import { getToolName } from "ai";
import i18n, { type SelectorParam, type TFunction } from "i18next";
import type { CmsToolUIPart } from "@/client/lib/ai/messages";
import { ENTRY_TOOL_KINDS, ENTRY_TOOL_PREFIXES, isRefusal } from "@/shared/tools/types";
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

// The per-collection tools are named `writeEntry_<collection>` /
// `editEntry_<collection>`, so the collection comes from the tool name.
const ENTRY_WRITES: Array<[prefix: string, message: Message]> = [
  [ENTRY_TOOL_PREFIXES.write, ($) => $.ai.tools.wrote],
  [ENTRY_TOOL_PREFIXES.edit, ($) => $.ai.tools.edited],
];

type ToolTitle = keyof typeof en.ai.toolTitles;

const isTitled = (name: string): name is ToolTitle => i18n.exists(`ai.toolTitles.${name}`);

/** What a tool does, for a call that has no summary of its own, in the catalog's words where it has no translation. */
export function toolTitle(name: string, t: TFunction): string {
  for (const kind of ENTRY_TOOL_KINDS) {
    const prefix = ENTRY_TOOL_PREFIXES[kind];

    if (name.startsWith(prefix)) {
      return t(($) => $.ai.entryToolTitles[kind], { collection: name.slice(prefix.length) });
    }
  }

  return isTitled(name) ? t(($) => $.ai.toolTitles[name]) : (cmsToolCatalog[name]?.title ?? name);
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
  const id = text(input.id);
  const collection = text(input.collection);
  const newId = text(input.newId);
  const oldPath = text(input.oldPath);
  const newPath = text(input.newPath);
  const path = text(input.path);

  for (const [prefix, message] of ENTRY_WRITES) {
    if (name.startsWith(prefix) && id) {
      const written = name.slice(prefix.length);

      return {
        description: t(message, { collection: written, id }),
        collection: written,
        entryId: id,
      };
    }
  }

  // Both id-to-id tools read the same way and land the user on the new entry.
  const copied = (message: Message): ToolSummary | null =>
    collection && id && newId
      ? {
          description: t(message, { collection, id, newId }),
          collection,
          entryId: newId,
        }
      : null;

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

    case "renameMedia":
      return oldPath && newPath
        ? { description: t(($) => $.ai.tools.renamedMedia, { oldPath, newPath }) }
        : null;

    case "deleteMedia":
      return path ? { description: t(($) => $.ai.tools.deletedMedia, { path }) } : null;

    default:
      return null;
  }
}
