/** The assistant's messages, apart from the agent so none of it needs a model or a store to run. */
import {
  getToolName,
  isStaticToolUIPart,
  isToolUIPart,
  type DataUIPart,
  type FinishReason,
  type InferUITools,
  type StoppedBy,
  type TextPart,
  type ToolSet,
  type ToolUIPart,
  type UIMessage,
} from "ai";
import { INTERRUPTED } from "@/shared/tools/types";
import type { z } from "astro/zod";
import { ASK_TOOL, NOT_ANSWERED } from "@/client/lib/ai/ask";

/** What a message keeps of how its turn ended. */
export interface CmsMessageMetadata {
  finishReason?: FinishReason;
  stoppedBy?: StoppedBy;
}

/** What the composer sends beside text and images. */
type CmsDataParts = {
  /** An attached document, as the text it was read to. */
  document: { name: string; text: string };
  /** Attachments saved to the media library, as content references them. */
  savedMedia: { refs: string[] };
};

/** Projected from the catalog at runtime, so tool inputs arrive as `unknown`. */
type CmsTools = InferUITools<ToolSet>;

export type CmsUIMessage = UIMessage<CmsMessageMetadata, CmsDataParts, CmsTools>;

export type CmsUIPart = CmsUIMessage["parts"][number];

export type CmsToolUIPart = ToolUIPart<CmsTools>;

/** Marks the text of a document, which the provider ignores, so a step short of room can leave it out. */
const DOCUMENT_OPTIONS = { cms: { document: true } };

/** A data part as the model reads it. */
export function dataPartText(part: DataUIPart<CmsDataParts>): TextPart {
  switch (part.type) {
    case "data-document":
      return {
        type: "text",
        text: `Attached document "${part.data.name}":\n\n${part.data.text}`,
        providerOptions: DOCUMENT_OPTIONS,
      };
    case "data-savedMedia":
      return {
        type: "text",
        text: `Attached media saved to the media library, reference these paths when using them in content:\n${part.data.refs.map((ref) => `- ${ref}`).join("\n")}`,
      };
  }
}

export const isDocumentText = (part: TextPart): boolean =>
  part.providerOptions?.cms?.document === true;

/** The input of a call of the named tool once it is complete, undefined for other calls and malformed inputs. */
export function toolInput<T extends z.ZodType>(
  part: CmsToolUIPart,
  name: string,
  schema: T,
): z.output<T> | undefined {
  return getToolName(part) === name && part.state !== "input-streaming"
    ? schema.safeParse(part.input).data
    : undefined;
}

/** Ends the tool calls a stopped turn left without a result, dropping those that never ran, so the next request can continue. */
export function settleToolCalls(message: CmsUIMessage): CmsUIMessage {
  if (!message.parts.some(unsettled)) return message;

  return {
    ...message,
    parts: message.parts.flatMap((part): CmsUIPart[] => {
      if (!isStaticToolUIPart(part) || !unsettled(part)) return [part];

      return part.state === "input-available"
        ? [
            {
              ...part,
              state: "output-error",
              errorText: getToolName(part) === ASK_TOOL ? NOT_ANSWERED : INTERRUPTED,
            },
          ]
        : [];
    }),
  };
}

const unsettled = (part: CmsUIPart): boolean =>
  isStaticToolUIPart(part) &&
  (part.state === "input-streaming" || part.state === "input-available");

/** Why a finished turn stopped short of an answer, undefined when it did not. */
type StopReason = "stepLimit" | "length" | "contentFilter" | "noAnswer";

export function stopReason({ metadata, parts }: CmsUIMessage): StopReason | undefined {
  if (metadata?.stoppedBy === "stop-condition") return "stepLimit";

  switch (metadata?.finishReason) {
    case "length":
      return "length";
    case "content-filter":
      return "contentFilter";
    case "stop": {
      // Such as a tool call the gateway could not parse, which leaves only reasoning.
      const last = parts.findLast(
        (part) => part.type === "text" || part.type === "reasoning" || isToolUIPart(part),
      );

      return last?.type === "text" && last.text.trim() !== "" ? undefined : "noAnswer";
    }
    default:
      return undefined;
  }
}

/** The chat as resuming it needs it. */
interface Resumable {
  messages: CmsUIMessage[];
  sendMessage: () => Promise<void>;
  regenerate: () => Promise<void>;
}

/**
 * Picks a turn up where it ended. A reply is continued rather than regenerated,
 * since the tool calls it made already changed content and would run again.
 */
export function resume(chat: Resumable): Promise<void> {
  return chat.messages.at(-1)?.role === "assistant" ? chat.sendMessage() : chat.regenerate();
}
