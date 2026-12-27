/**
 * The tool catalog as the in-app assistant's AI SDK sees it.
 *
 * One of three projections of the same object (the WebMCP surface is another, an
 * MCP server would be a third). Each input schema reaches the SDK through
 * {@link sdkSchema}, and each call runs through {@link runTool}, which orders the writes.
 */
import { tool, type ToolSet } from "ai";
import { cmsToolCatalog, runTool } from "@/client/lib/tools";
import { truncate } from "@/client/lib/ai/history";
import { sdkSchema } from "@/client/lib/ai/schema";

/** The most of one result the model reads, about 8k tokens, while the chat keeps all of it. */
const MAX_RESULT_CHARS = 32_000;

const resultText = (output: unknown): string =>
  truncate(
    // `undefined` has no JSON form.
    JSON.stringify(output) ?? "null",
    MAX_RESULT_CHARS,
    "Ask for less at once, such as a smaller page.",
  );

export const cmsTools: ToolSet = Object.fromEntries(
  Object.entries(cmsToolCatalog).map(([name, cmsTool]) => [
    name,
    tool({
      description: cmsTool.description,
      inputSchema: sdkSchema(cmsTool.inputSchema),
      execute: (input, { abortSignal }) => runTool(cmsTool, input, abortSignal),
      toModelOutput: ({ output }) => ({ type: "text", value: resultText(output) }),
    }),
  ]),
);
