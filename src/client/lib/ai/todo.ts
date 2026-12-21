/** A list of the steps of a task, which the model plans and tracks and the chat shows. */
import { tool, type ToolSet } from "ai";
import { z } from "astro/zod";
import { sdkSchema } from "@/client/lib/ai/schema";

export const TODO_TOOL = "todo_write";

const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;

export const todoListSchema = z.object({
  todos: z.array(
    z.object({
      content: z.string().describe("What to do, in a few words"),
      status: z.enum(TODO_STATUSES),
    }),
  ),
});

export type Todo = z.infer<typeof todoListSchema>["todos"][number];

export const todoTools: ToolSet = {
  [TODO_TOOL]: tool({
    description:
      "Write your todo list for a task with several steps, replacing the previous list. " +
      "Keep exactly one item in_progress while you work, and mark each item completed as soon as it is done.",
    inputSchema: sdkSchema(todoListSchema),
    execute: ({ todos }) => {
      const done = todos.filter((todo) => todo.status === "completed").length;

      return Promise.resolve(`Saved the list, ${done} of ${todos.length} items are completed.`);
    },
  }),
};
