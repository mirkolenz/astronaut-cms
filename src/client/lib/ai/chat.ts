import { Chat } from "@ai-sdk/react";
import type { CmsUIMessage } from "@/client/lib/ai/agent";
import { cmsTransport } from "@/client/lib/ai/transport";

/** The one conversation, which outlives the assistant view as navigation never reloads the document. */
export const chat = new Chat<CmsUIMessage>({ transport: cmsTransport });

/** Starts a new conversation on the shared Chat. */
export function clearChat(): void {
  chat.messages = [];
  chat.clearError();
}
