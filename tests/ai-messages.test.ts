import { expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { boundHistory, jsonBytes, TurnTooLargeError } from "@/client/lib/ai/history";
import { errorReport } from "@/client/lib/ai/errors";
import { dataPartText, resume, settleToolCalls, type CmsUIMessage } from "@/client/lib/ai/messages";
import { NOT_ANSWERED, questionsAnswered } from "@/client/lib/ai/ask";

// A reply's tool calls already changed content, so retrying or continuing one
// must not run them again by regenerating it.
it("continues a reply and regenerates only after the user's message", async () => {
  const calls: string[] = [];
  const chat = (role: CmsUIMessage["role"]) => ({
    messages: [{ id: "1", role, parts: [] }],
    sendMessage: async () => void calls.push("continue"),
    regenerate: async () => void calls.push("regenerate"),
  });

  await resume(chat("assistant"));
  await resume(chat("user"));

  expect(calls).toEqual(["continue", "regenerate"]);
});

it("leaves an earlier document out once nothing else fits", () => {
  const document = dataPartText({
    type: "data-document",
    data: { name: "notes.txt", text: "x".repeat(10_000) },
  });
  const messages: ModelMessage[] = [
    { role: "user", content: [{ type: "text", text: "Summarize" }, document] },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Thanks" },
  ];
  const bounded = boundHistory(messages, 1_000);

  expect(jsonBytes(bounded)).toBeLessThan(1_000);
  expect(bounded[0]?.content).toEqual([
    { type: "text", text: "Summarize" },
    { type: "text", text: expect.stringContaining("removed") },
  ]);
});

it("drops the oldest turns of plain text until the history fits", () => {
  const text = (role: "user" | "assistant", size: number): ModelMessage => ({
    role,
    content: "x".repeat(size),
  });
  const messages = [
    text("user", 400),
    text("assistant", 400),
    text("user", 400),
    text("user", 100),
  ];

  expect(boundHistory(messages, 1_100)).toEqual(messages.slice(2));
  expect(boundHistory(messages, 400)).toEqual(messages.slice(3));
});

it("refuses a turn that does not fit on its own", () => {
  const turn: ModelMessage[] = [{ role: "user", content: "x".repeat(5_000) }];

  expect(() => boundHistory(turn, 1_000)).toThrow(TurnTooLargeError);
  expect(errorReport(new TurnTooLargeError()).kind).toBe("tooLarge");
});

// A reply waits on its questions, continues once they are answered, and the model learns when they were not.
it("continues after answered questions and settles unanswered ones", () => {
  const open: CmsUIMessage = {
    id: "1",
    role: "assistant",
    parts: [
      { type: "step-start" },
      { type: "tool-ask_user", toolCallId: "1", state: "input-available", input: {} },
    ],
  };
  const answered: CmsUIMessage = {
    ...open,
    parts: [
      { type: "step-start" },
      { type: "tool-ask_user", toolCallId: "1", state: "output-available", input: {}, output: [] },
    ],
  };

  expect(questionsAnswered({ messages: [open] })).toBe(false);
  expect(questionsAnswered({ messages: [answered] })).toBe(true);
  expect(settleToolCalls(open).parts[1]).toMatchObject({
    state: "output-error",
    errorText: NOT_ANSWERED,
  });
});
