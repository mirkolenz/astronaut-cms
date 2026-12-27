import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ReasoningUIPart } from "ai";
import { Brain } from "lucide-react";
import { Markdown } from "@/client/components/ai/markdown";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/client/components/ui/trace";

/**
 * The model's own reasoning: expanded while it streams, collapsed once it is
 * done, and left closed for a trace already in the transcript.
 */
function ReasoningTraceView({ part }: { part: ReasoningUIPart }) {
  const { t } = useTranslation();
  const isStreaming = part.state === "streaming";
  // As the editor last toggled it, which wins over opening and closing with the stream.
  const [toggled, setToggled] = useState<boolean>();

  return (
    <TraceCollapsible open={toggled ?? isStreaming} onOpenChange={setToggled}>
      <TraceCollapsibleTrigger>
        <TraceLine status={isStreaming ? "running" : undefined}>
          <TraceIcon>
            <Brain />
          </TraceIcon>
          <TraceTitle>{isStreaming ? t(($) => $.ai.thinking) : t(($) => $.ai.thought)}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>

      <TraceCollapsibleContent>
        <Markdown streaming={isStreaming}>{part.text}</Markdown>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

// The chat re-renders while tokens stream, so every finished trace above the
// live one would otherwise re-render with it. The comparator has to read values:
// the SDK appends to `part.text` in place, leaving the object identical.
export const ReasoningTrace = memo(
  ReasoningTraceView,
  (prev, next) => prev.part.text === next.part.text && prev.part.state === next.part.state,
);
