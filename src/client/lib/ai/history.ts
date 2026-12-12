/** Keeps what a step sends within what the relay forwards, the chat itself keeping everything. */
import { pruneMessages, type ModelMessage } from "ai";
import config from "@/client/lib/config";
import { isDocumentText } from "@/client/lib/ai/messages";

/** A share of what one relay request may take. */
export const requestBudget = (fraction: number): number =>
  (config.ai?.limits.maxRequestBytes ?? 0) * fraction;

/** The bytes a value takes as JSON, which is how it travels. */
export const jsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** The head and the tail of a text, with a note on what was cut, fitting `limit` so it is cut only once. */
export function truncate(text: string, limit: number, hint = ""): string {
  if (text.length <= limit) return text;

  const note = (omitted: number) =>
    `\n\n[${omitted} of ${text.length} characters omitted.${hint && ` ${hint}`}]\n\n`;
  // The note with the most omitted characters is the longest.
  const half = Math.max(Math.floor((limit - note(text.length).length) / 2), 0);

  return `${text.slice(0, half)}${note(text.length - 2 * half)}${text.slice(text.length - half)}`;
}

const OMITTED_FILE = "[An attached file was removed from the conversation to save space.]";

/** Turns the files and documents of all but the last message into a note. */
const withoutEarlierFiles = (messages: ModelMessage[]): ModelMessage[] =>
  messages.map((message, index) =>
    index === messages.length - 1 || message.role !== "user" || typeof message.content === "string"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === "text" && !isDocumentText(part)
              ? part
              : { type: "text" as const, text: OMITTED_FILE },
          ),
        },
  );

/** Ever deeper cuts, each applied on top of the ones before it. */
const CUTS: ((messages: ModelMessage[]) => ModelMessage[])[] = [
  (messages) => pruneMessages({ messages, reasoning: "before-last-message" }),
  ...[20, 10, 4, 1].map(
    (n) => (messages: ModelMessage[]) =>
      pruneMessages({ messages, toolCalls: `before-last-${n}-messages` }),
  ),
  withoutEarlierFiles,
];

/** The messages unchanged when they fit `budget` bytes, otherwise cut until they do or nothing is left to cut. */
export function boundHistory(messages: ModelMessage[], budget: number): ModelMessage[] {
  let bounded = messages;

  for (const cut of CUTS) {
    if (jsonBytes(bounded) <= budget) return bounded;

    bounded = cut(bounded);
  }

  return bounded;
}
