import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Circle, CircleCheck, CircleDot, ListTodo } from "lucide-react";
import { cn } from "cn";
import { ToolTrace } from "@/client/components/ai/tool-call";
import { toolInput, type CmsToolUIPart } from "@/client/lib/ai/messages";
import { TODO_TOOL, todoListSchema, type Todo } from "@/client/lib/ai/todo";

const ICONS: Record<Todo["status"], ReactNode> = {
  pending: <Circle />,
  in_progress: <CircleDot />,
  completed: <CircleCheck />,
};

/** A todo list of the model, where the item in progress stands out and completed ones are struck through. */
export function TodoCall({ part }: { part: CmsToolUIPart }) {
  const { t } = useTranslation();
  const todos = toolInput(part, TODO_TOOL, todoListSchema)?.todos;

  if (!todos) return null;

  const done = todos.filter((todo) => todo.status === "completed").length;

  return (
    <ToolTrace
      icon={<ListTodo />}
      title={t(($) => $.ai.todo.title)}
      description={t(($) => $.ai.todo.progress, { done, total: todos.length })}
    >
      <ul className="flex flex-col gap-1 text-sm">
        {todos.map((todo, index) => (
          <li
            key={index}
            className={cn(
              "flex items-start gap-2 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0",
              todo.status === "in_progress" && "font-medium text-foreground",
              todo.status === "completed" && "line-through",
            )}
          >
            {ICONS[todo.status]}
            <span className="sr-only">{t(($) => $.ai.todo.statuses[todo.status])}</span>
            <span>{todo.content}</span>
          </li>
        ))}
      </ul>
    </ToolTrace>
  );
}
