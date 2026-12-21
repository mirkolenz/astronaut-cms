import { jsonSchema, type Schema } from "ai";
import { z } from "astro/zod";
import { isRecord } from "@/shared/field-schema";

/**
 * A tool's input schema as the SDK's own Zod conversion would give it: the input
 * side, and every object closed, as providers with strict tool calls require.
 * Built with astro's Zod, since the SDK's bundled copy would read its internals.
 * The SDK validates a tool call with it, which is why the bindings do not.
 */
export function sdkSchema<T extends z.ZodType>(schema: T): Schema<z.output<T>> {
  return jsonSchema(
    () =>
      z.toJSONSchema(schema, {
        target: "draft-07",
        io: "input",
        override: ({ jsonSchema: node }) => {
          // A record names its keys and is open on purpose, other objects are closed unless they type their extras.
          const typesExtras =
            isRecord(node.additionalProperties) &&
            Object.keys(node.additionalProperties).length > 0;

          if (node.type === "object" && node.propertyNames === undefined && !typesExtras) {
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
