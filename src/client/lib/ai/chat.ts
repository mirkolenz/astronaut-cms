import { Chat } from "@ai-sdk/react";
import { questionsAnswered } from "@/client/lib/ai/ask";
import { settleToolCalls, type CmsUIMessage } from "@/client/lib/ai/messages";
import { cmsTransport } from "@/client/lib/ai/transport";
import { unmountResets } from "@/client/lib/unmount";

/** The one conversation, which outlives the assistant view as navigation never reloads the document. */
export const chat: Chat<CmsUIMessage> = new Chat<CmsUIMessage>({
  transport: cmsTransport,
  sendAutomaticallyWhen: questionsAnswered,
  onFinish: ({ messages, isAbort, isDisconnect, isError }) => {
    const last = messages.at(-1);

    if (!(isAbort || isDisconnect || isError) || !last) return;

    const settled = settleToolCalls(last);

    if (settled !== last) chat.messages = messages.with(-1, settled);
  },
});

/** Starts a new conversation on the shared Chat. */
export function clearChat(): void {
  chat.messages = [];
  chat.clearError();
}

unmountResets.add(() => {
  void chat.stop();
  clearChat();
});
