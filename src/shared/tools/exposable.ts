/**
 * Whether a collection can become a pair of tools at all. A gateway rejects the whole request over one
 * bad tool name and WebMCP rejects a promise nobody watches, so the answer decides both what the
 * catalog offers and what the integration tells the person who can fix it.
 */
import { z } from "astro/zod";
import { collectionDataSchema, collectionPatchSchema } from "@/shared/collection-schema";
import type { CollectionManifestEntry } from "@/shared/types";
import { errorMessage } from "@/shared/errors";
import { ENTRY_TOOL_KINDS, entryToolName } from "@/shared/tools/types";

/** What a tool may be called, as the strictest consumer allows: WebMCP takes `[A-Za-z0-9_.-]` up to 128, a gateway `[A-Za-z0-9_-]` up to 64. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** The two tools a collection gets, which is also what its name has to survive. */
const entryToolNames = (collection: string): string[] =>
  ENTRY_TOOL_KINDS.map((kind) => entryToolName(kind, collection));

/**
 * Why this collection cannot be offered to an agent, or null when it can. The schema check is the round
 * trip the browser makes, so a schema that cannot survive it is reported at build, not in a browser console.
 */
export function unexposable(name: string, col: CollectionManifestEntry): string | null {
  const refused = entryToolNames(name).find((tool) => !TOOL_NAME_PATTERN.test(tool));

  if (refused) {
    return `"${refused}" is not a usable tool name (letters, digits, "_" and "-" only, at most 64 characters).`;
  }

  try {
    for (const schema of [collectionDataSchema(col), collectionPatchSchema(col)]) {
      z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" });
    }
  } catch (error) {
    const reason = errorMessage(error);

    return `its schema cannot be described to an agent: ${reason}`;
  }

  return null;
}
