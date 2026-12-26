/** Keeps what a step sends within what the relay forwards, the chat itself keeping everything. */
import { pruneMessages, type ModelMessage } from "ai";
import i18n from "i18next";
import { config } from "@/client/lib/config";
import { isDocumentText } from "@/client/lib/ai/messages";

/** A share of what one relay request may take. */
export const requestBudget = (fraction: number): number =>
  (config.ai?.limits.maxRequestBytes ?? 0) * fraction;

/** The bytes a value takes as JSON, which is how it travels. */
export const jsonBytes = (value: unknown): number => new Blob([JSON.stringify(value)]).size;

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

/** The turn being answered does not fit a request on its own, which only the user can shorten. */
export class TurnTooLargeError extends Error {
  constructor() {
    super(i18n.t(($) => $.ai.turnTooLarge));
  }
}

/**
 * Drops the oldest turns, each running from a user message up to the next one,
 * so a tool call is never kept without its result. The last turn always stays.
 */
function withoutOldestTurns(messages: ModelMessage[], budget: number): ModelMessage[] {
  const starts = messages.flatMap(({ role }, index) => (role === "user" ? [index] : []));
  // The JSON bytes of each tail of the messages, each message measured once: brackets, messages and commas.
  const tails: number[] = [];
  let bytes = 1;

  for (let index = messages.length - 1; index >= 0; index--) {
    bytes += jsonBytes(messages[index]) + 1;
    tails[index] = bytes;
  }

  const start = starts.slice(1).find((index) => (tails[index] ?? 0) <= budget);

  return messages.slice(start ?? starts.at(-1) ?? 0);
}

/**
 * The messages unchanged when they fit `budget` bytes, otherwise cut until they do.
 * Throws when the turn being answered does not fit on its own.
 */
export function boundHistory(messages: ModelMessage[], budget: number): ModelMessage[] {
  let bounded = messages;

  for (const cut of CUTS) {
    if (jsonBytes(bounded) <= budget) return bounded;

    bounded = cut(bounded);
  }

  if (jsonBytes(bounded) <= budget) return bounded;

  bounded = withoutOldestTurns(bounded, budget);

  if (jsonBytes(bounded) > budget) throw new TurnTooLargeError();

  return bounded;
}
