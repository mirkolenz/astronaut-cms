import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { ChatComposer } from "@/client/components/ai/chat-composer";
import { ChatError, ChatMessages } from "@/client/components/ai/chat-view";
import { useCmsChat } from "@/client/hooks/use-cms-chat";
import { config } from "@/client/lib/config";

export const Route = createFileRoute("/assistant")({
  component: AssistantPage,
});

// The conversation lives in the shared Chat, so leaving and returning resumes it.
function AssistantPage() {
  const { t } = useTranslation();
  const chat = useCmsChat();

  // The menu only links here when the assistant is enabled, guard anyway.
  if (!config.ai) return null;

  const column = "mx-auto w-full max-w-3xl";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">{t(($) => $.ai.title)}</h1>
      <ChatMessages chat={chat} className={column} />
      <ChatError chat={chat} className={cn(column, "mt-2")} />
      <ChatComposer chat={chat} className={cn(column, "mt-2 shrink-0")} />
    </div>
  );
}
