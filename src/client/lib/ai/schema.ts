import { jsonSchema, type Schema } from "ai";
import { z } from "astro/zod";

/**
 * A tool's input schema as the SDK's own Zod conversion would give it: the input
 * side, and every object closed, as providers with strict tool calls require.
 * Built with astro's Zod, since the SDK would otherwise convert it with the Zod
 * it bundles, a second copy reading the first's internals. The SDK validates a
 * tool call with it, which is why the bindings do not.
 */
export function sdkSchema<T extends z.ZodType>(schema: T): Schema<z.output<T>> {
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
