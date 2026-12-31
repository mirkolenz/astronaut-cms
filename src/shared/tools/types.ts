/**
 * What the CMS offers an agent, stated once and bound to a protocol elsewhere: a tool is a name,
 * a description, a Zod schema and a function, which each binding projects into its own shape.
 */
import type { z } from "astro/zod";
import type { CmsCall } from "@/server/operations";
import type { DescribedComponent } from "@/shared/field-schema";
import type { ContentI18n } from "@/shared/i18n";
import type { ClientMediaConfig } from "@/shared/media";
import type { AgentOperation } from "@/shared/operations";
import type { CollectionManifest } from "@/shared/types";

/** How a tool reaches the CMS, which is the operations open to agents alone, as a type-only import so no server code reaches the browser. */
export type AgentCall = CmsCall<AgentOperation>;

/** What the tools need to know about the deployment beyond what they can ask it. */
export interface ToolConfig {
  media: ClientMediaConfig;
  contentI18n: ContentI18n | null;
  collections: CollectionManifest;
  components: Record<string, DescribedComponent>;
}

export interface ToolContext {
  call: AgentCall;
  config: ToolConfig;
}

/** What an agent learns about a tool before calling it, in the CMS's terms rather than a protocol's, which the binding maps. */
export interface ToolAnnotations {
  /** Calling it changes nothing, so trying it is always safe. */
  readOnly?: boolean;
  /** It removes or moves something a human would want to have agreed to. */
  destructive?: boolean;
  /** Its result carries editor-authored text, which is data and never instruction. */
  untrustedOutput?: boolean;
}

interface CmsTool<Schema extends z.ZodType = z.ZodType> {
  /** Short human label, for an agent that shows one rather than the name. */
  title: string;
  description: string;
  inputSchema: Schema;
  /** Absent where a tool is an ordinary write: nothing to hint at. */
  annotations?: ToolAnnotations;
  /** The collection a per-collection entry tool writes to, and how. */
  entry?: EntryTool;
  /**
   * A method rather than a property, so a tool with a narrow input stays assignable to the erased
   * {@link AnyCmsTool}. Every binding parses its input through `inputSchema` first, which makes that sound.
   */
  execute(input: z.output<Schema>, signal?: AbortSignal): Promise<unknown>;
}

export type AnyCmsTool = CmsTool;

/** The catalog, as a binding receives it. */
export type CmsToolSet = Record<string, AnyCmsTool>;

/** The two tools a collection gets, each named by its prefix and the collection. */
export const ENTRY_TOOL_KINDS = ["write", "edit"] as const;

export type EntryToolKind = (typeof ENTRY_TOOL_KINDS)[number];

export interface EntryTool {
  kind: EntryToolKind;
  collection: string;
}

const ENTRY_TOOL_PREFIXES: Record<EntryToolKind, string> = {
  write: "writeEntry_",
  edit: "editEntry_",
};

export const entryToolName = (kind: EntryToolKind, collection: string): string =>
  `${ENTRY_TOOL_PREFIXES[kind]}${collection}`;

/** The result of a call that was stopped before it answered, whichever binding stopped it. */
export const INTERRUPTED =
  "Interrupted before a result was recorded. The change may or may not have been applied. Call getChanges to check before repeating it.";

/** A tool's result as the text an agent reads, `undefined` having no JSON form. */
export const resultText = (value: unknown): string => JSON.stringify(value) ?? "null";

/** A refusal the content caused, which is an answer rather than a failure. */
interface ToolRefusal {
  error: string;
}

export const isRefusal = (value: unknown): value is ToolRefusal =>
  typeof value === "object" && value !== null && "error" in value;

/** Identity, for its inference: it pins `Schema` from `inputSchema` so `execute` receives the parsed output. */
export function defineTool<Schema extends z.ZodType>(tool: CmsTool<Schema>): CmsTool<Schema> {
  return tool;
}
