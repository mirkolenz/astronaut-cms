/**
 * The tool catalog as the in-app assistant's AI SDK sees it.
 *
 * One of three projections of the same object (the WebMCP surface is another, an
 * MCP server would be a third). Each input schema reaches the SDK as JSON Schema
 * with a validator, both from astro's Zod that built it, since the SDK would
 * otherwise convert it with the Zod it bundles, a second copy reading the first's
 * internals. The SDK validates a tool call with it, which is why this binding does not.
 */
import { jsonSchema, tool, type Schema, type ToolSet } from "ai";
import { z } from "astro/zod";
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

/**
 * A tool's input schema as the SDK's own Zod conversion would give it: the input
 * side, and every object closed, as providers with strict tool calls require.
 */
function sdkSchema<T extends z.ZodType>(schema: T): Schema<z.output<T>> {
  return jsonSchema(
    () =>
      z.toJSONSchema(schema, {
        target: "draft-07",
        io: "input",
        override: ({ jsonSchema: node }) => {
          if (node.type === "object" && typeof node.additionalProperties !== "object") {
            node.additionalProperties = false;
          }
        },
      }),
    {
      validate: async (value) => {
        const result = await schema.safeParseAsync(value);

        return result.success
          ? { success: true, value: result.data }
          : { success: false, error: result.error };
      },
    },
  );
}

export const cmsTools: ToolSet = Object.fromEntries(
  Object.entries(cmsToolCatalog).map(([name, cmsTool]) => [
    name,
    tool({
      description: cmsTool.description,
      inputSchema: sdkSchema(cmsTool.inputSchema),
      execute: (input) => cmsTool.execute(input),
      toModelOutput: ({ output }) => ({ type: "text", value: resultText(output) }),
    }),
  ]),
);
