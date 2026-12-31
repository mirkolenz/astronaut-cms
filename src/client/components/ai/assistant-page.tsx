import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { ChatComposer } from "@/client/components/ai/chat-composer";
import { ChatError, ChatMessages } from "@/client/components/ai/chat-view";
import { useCmsChat } from "@/client/lib/ai/use-cms-chat";

// The conversation lives in the shared Chat, so leaving and returning resumes it.
export function AssistantPage() {
  const { t } = useTranslation();
  const chat = useCmsChat();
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
