/**
 * The tool catalog as the in-app assistant's AI SDK sees it.
 *
 * One of three projections of the same object (the WebMCP surface is another, an
 * MCP server would be a third), and the thinnest: the SDK already speaks Zod
 * schemas and async functions, so nothing is translated here beyond dropping the
 * metadata it has no slot for. It validates a tool call against the schema
 * itself, which is why this binding does not.
 */
import { tool, type ToolSet } from "ai";
import { cmsToolCatalog } from "@/client/lib/tools";
import { truncate } from "@/client/lib/ai/history";

/** The most of one result the model reads, about 8k tokens, while the chat keeps all of it. */
const MAX_RESULT_CHARS = 32_000;

// Every later step sends each result again, so each is turned to text once.
const resultTexts = new WeakMap<object, string>();

function resultText(output: unknown): string {
  const key = typeof output === "object" && output !== null ? output : undefined;
  const cached = key && resultTexts.get(key);

  if (cached !== undefined) return cached;

  const text = truncate(
    JSON.stringify(output),
    MAX_RESULT_CHARS,
    "Ask for less at once, such as a smaller page.",
  );

  if (key) resultTexts.set(key, text);

  return text;
}

export const cmsTools: ToolSet = Object.fromEntries(
  Object.entries(cmsToolCatalog).map(([name, cmsTool]) => [
    name,
    tool({
      description: cmsTool.description,
      inputSchema: cmsTool.inputSchema,
      execute: (input) => cmsTool.execute(input),
      toModelOutput: ({ output }) => ({ type: "text", value: resultText(output) }),
    }),
  ]),
);
