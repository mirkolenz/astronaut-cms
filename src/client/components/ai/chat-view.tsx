import { useTranslation } from "react-i18next";
import { ArrowDown, Bot, FileText } from "lucide-react";
import { getToolName, isStaticToolUIPart } from "ai";
import { cn } from "cn";
import { resume, stopReason, type CmsUIMessage } from "@/client/lib/ai/messages";
import { ASK_TOOL } from "@/client/lib/ai/ask";
import { TODO_TOOL } from "@/client/lib/ai/todo";
import { AskCall } from "@/client/components/ai/ask-call";
import { TodoCall } from "@/client/components/ai/todo-call";
import { errorReport } from "@/client/lib/ai/errors";
import { contactName } from "@/client/lib/errors";
import { clearChat } from "@/client/lib/ai/chat";
import {
  Attachment,
  AttachmentContent,
  AttachmentMedia,
  AttachmentTitle,
} from "@/client/components/ui/attachment";
import { Markdown } from "@/client/components/ai/markdown";
import { ReasoningTrace } from "@/client/components/ai/reasoning-trace";
import { ToolCall } from "@/client/components/ai/tool-call";
import { Button } from "@/client/components/ui/button";
import { ErrorBanner } from "@/client/components/error-banner";
import { Bubble, BubbleContent } from "@/client/components/ui/bubble";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/client/components/ui/empty";
import { Message, MessageContent } from "@/client/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/client/components/ui/message-scroller";
import { TraceLine, TraceTitle } from "@/client/components/ui/trace";
import type { CmsChat } from "@/client/lib/ai/use-cms-chat";

function SavedMedia({ refs }: { refs: string[] }) {
  const { t } = useTranslation();

  return (
    <p className="self-end text-xs text-muted-foreground">
      {t(($) => $.ai.savedMedia, { refs: refs.join(", ") })}
    </p>
  );
}

/** One part of a message, null for those the OpenAI-compatible protocol never produces and step boundaries. */
function MessagePart({
  part,
  role,
  active = false,
}: {
  part: CmsUIMessage["parts"][number];
  role: CmsUIMessage["role"];
  /** Whether the part belongs to the last message of a chat that waits for the user. */
  active?: boolean;
}) {
  if (part.type === "text") {
    return role === "user" ? (
      <Bubble variant="muted">
        <BubbleContent className="whitespace-pre-wrap">{part.text}</BubbleContent>
      </Bubble>
    ) : (
      <Markdown streaming={part.state === "streaming"}>{part.text}</Markdown>
    );
  }

  if (part.type === "reasoning") return <ReasoningTrace part={part} />;

  // The text goes to the model, the editor only needs to see what was attached.
  if (part.type === "data-document") {
    return (
      <Attachment size="sm" className="self-end">
        <AttachmentMedia variant="icon">
          <FileText />
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle>{part.data.name}</AttachmentTitle>
        </AttachmentContent>
      </Attachment>
    );
  }

  if (part.type === "data-savedMedia") return <SavedMedia refs={part.data.refs} />;

  if (part.type === "file" && part.mediaType.startsWith("image/")) {
    return <img src={part.url} alt={part.filename ?? ""} className="max-h-64 w-fit rounded-2xl" />;
  }

  // Every CMS tool is statically defined, so no dynamic tool parts.
  if (isStaticToolUIPart(part)) {
    switch (getToolName(part)) {
      case ASK_TOOL:
        return <AskCall part={part} active={active} />;
      case TODO_TOOL:
        return <TodoCall part={part} />;
      default:
        return <ToolCall part={part} />;
    }
  }

  return null;
}

/** Why a turn stopped short, which the transcript would not show otherwise. */
function StopNotice({ message, onContinue }: { message: CmsUIMessage; onContinue?: () => void }) {
  const { t } = useTranslation();
  const reason = stopReason(message);

  if (!reason) return null;

  return (
    <div className="flex items-center gap-2">
      <TraceLine>
        <TraceTitle>{t(($) => $.ai.stopped[reason])}</TraceTitle>
      </TraceLine>
      {onContinue && (
        <Button variant="outline" size="xs" onClick={onContinue}>
          {t(($) => $.ai.continue)}
        </Button>
      )}
    </div>
  );
}

/**
 * Whether the agent is busy without looking busy. Only streaming text and
 * streaming reasoning draw themselves as they arrive.
 * Everything else is a silent wait, such as the prefill before a step's first token,
 * a tool's arguments streaming into a collapsed card, the tool running,
 * and the model being called again with its result.
 */
function isWorkingSilently({ status, messages }: CmsChat): boolean {
  const part = messages.at(-1)?.parts.at(-1);
  const animating =
    (part?.type === "text" || part?.type === "reasoning") && part.state === "streaming";

  return status === "submitted" || (status === "streaming" && !animating);
}

export function ChatMessages({ chat, className }: { chat: CmsChat; className?: string }) {
  const { t } = useTranslation();
  const { messages } = chat;
  // Only the turn the user sent last anchors, so a resumed conversation opens at its end.
  const anchor = messages.findLastIndex((m) => m.role === "user");

  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport aria-label={t(($) => $.ai.messages)}>
          <MessageScrollerContent className={cn("py-4", className)}>
            {messages.length === 0 && (
              <MessageScrollerItem className="flex flex-1">
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Bot />
                    </EmptyMedia>
                    <EmptyTitle>{t(($) => $.ai.emptyTitle)}</EmptyTitle>
                    <EmptyDescription>{t(($) => $.ai.emptyDescription)}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </MessageScrollerItem>
            )}

            {messages.map((m, index) => {
              // The last message of a chat that waits for the user.
              const awaiting = index === messages.length - 1 && chat.status === "ready";

              return (
                <MessageScrollerItem key={m.id} messageId={m.id} scrollAnchor={index === anchor}>
                  <Message align={m.role === "user" ? "end" : "start"}>
                    <MessageContent>
                      {m.parts.map((part, i) => (
                        <MessagePart key={i} part={part} role={m.role} active={awaiting} />
                      ))}
                      <StopNotice
                        message={m}
                        onContinue={awaiting ? () => void resume(chat) : undefined}
                      />
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              );
            })}

            {isWorkingSilently(chat) && (
              <MessageScrollerItem>
                <TraceLine status="running">
                  <TraceTitle>{t(($) => $.ai.working)}</TraceTitle>
                </TraceLine>
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton>
          <ArrowDown />
          <span className="sr-only">{t(($) => $.ai.scrollToEnd)}</span>
        </MessageScrollerButton>
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

export function ChatError({ chat, className }: { chat: CmsChat; className?: string }) {
  const { t } = useTranslation();

  if (!chat.error) return null;

  const report = errorReport(chat.error);

  return (
    <ErrorBanner
      title={t(($) => $.ai.errorKinds[report.kind])}
      className={className}
      action={
        <div className="flex gap-2">
          {/* A conversation the model cannot take any more is only fixed by starting over. */}
          {report.kind === "tooLarge" && (
            <Button variant="outline" size="sm" onClick={clearChat}>
              {t(($) => $.ai.newChat)}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void resume(chat)}>
            {t(($) => $.ai.retry)}
          </Button>
        </div>
      }
    >
      {report.message && <p className="break-words">{report.message}</p>}
      {report.kind === "server" && (
        <p>{t(($) => $.errors.askContact, { contact: contactName() })}</p>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer">{t(($) => $.ai.errorDetails)}</summary>
        <pre className="whitespace-pre-wrap break-words">{report.details}</pre>
      </details>
    </ErrorBanner>
  );
}
