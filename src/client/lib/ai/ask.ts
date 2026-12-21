/** The tool that asks the user questions, which ends the reply until they are answered. */
import {
  getToolName,
  isStaticToolUIPart,
  lastAssistantMessageIsCompleteWithToolCalls,
  tool,
  type ToolSet,
} from "ai";
import { z } from "astro/zod";
import { sdkSchema } from "@/client/lib/ai/schema";
import type { CmsUIMessage } from "@/client/lib/ai/messages";

export const ASK_TOOL = "ask_user";

const questionSchema = z.object({
  question: z.string().describe("The question"),
  options: z
    .array(z.string())
    .optional()
    .describe("Answers to choose from, the user can also write another one"),
  multiple: z.boolean().optional().describe("Allow choosing several options, default false"),
  optional: z.boolean().optional().describe("Allow skipping the question, default false"),
});

export const questionsSchema = z.object({ questions: z.array(questionSchema).min(1) });

export type Question = z.infer<typeof questionSchema>;

/** The answers to the questions in their order, where a skipped question has none. */
export const answersSchema = z.array(
  z.object({ question: z.string(), answers: z.array(z.string()) }),
);

export type Answers = z.infer<typeof answersSchema>;

/** What the model reads of questions the user did not answer. */
export const NOT_ANSWERED = "The user did not answer and wrote a new message instead.";

/** Without an execute function, the reply ends with the questions and continues once the user answered them, see {@link questionsAnswered}. */
export const askTools: ToolSet = {
  [ASK_TOOL]: tool({
    description:
      "Ask the user questions and wait for the answers. " +
      "Only ask when you need a decision or information that only the user has. " +
      "Offer options when the likely answers are known, the user can always write another answer.",
    inputSchema: sdkSchema(questionsSchema),
  }),
};

/** Whether the last step of the reply asked questions that the user answered, so that the reply continues. */
export function questionsAnswered({ messages }: { messages: CmsUIMessage[] }): boolean {
  const parts = messages.at(-1)?.parts ?? [];
  const step = parts.slice(parts.findLastIndex((part) => part.type === "step-start") + 1);

  return (
    lastAssistantMessageIsCompleteWithToolCalls({ messages }) &&
    step.some((part) => isStaticToolUIPart(part) && getToolName(part) === ASK_TOOL)
  );
}
