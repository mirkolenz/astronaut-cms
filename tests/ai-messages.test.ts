import { expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { boundHistory, jsonBytes } from "@/client/lib/ai/history";
import { dataPartText, resume, type CmsUIMessage } from "@/client/lib/ai/messages";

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
