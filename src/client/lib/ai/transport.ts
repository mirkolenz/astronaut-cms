import { createAgentUIStream, type ChatTransport, type ToolSet } from "ai";
import { cmsAgent } from "@/client/lib/ai/agent";
import { encodeError } from "@/client/lib/ai/errors";
import {
  dataPartText,
  settleToolCalls,
  type CmsMessageMetadata,
  type CmsUIMessage,
} from "@/client/lib/ai/messages";

/**
 * Drives the browser-side agent in-process instead of posting to an API route,
 * so no HTTP hop sits between the chat UI and the agent loop. Written out
 * rather than `DirectChatTransport`, which cannot convert data parts.
 */
export const cmsTransport: ChatTransport<CmsUIMessage> = {
  sendMessages: ({ messages, abortSignal }) =>
    createAgentUIStream<
      never,
      ToolSet,
      Record<string, unknown>,
      never,
      CmsMessageMetadata,
      CmsUIMessage
    >({
      agent: cmsAgent,
      // Such as questions the user moved on from, which the model cannot continue from otherwise.
      uiMessages: messages.map(settleToolCalls),
      abortSignal,
      convertDataPart: dataPartText,
      // Kept on the message, so the transcript can say why a turn ended early.
      messageMetadata: ({ part }) =>
        part.type === "finish"
          ? { finishReason: part.finishReason, stoppedBy: part.stoppedBy }
          : undefined,
      onError: encodeError,
      // A tool's own error says what to fix, so the model reads it unchanged.
      redactToolErrors: false,
    }),
  reconnectToStream: () => Promise.resolve(null),
};
