import type { ComponentPropsWithoutRef } from "react";
import { toast } from "@/client/components/ui/toast";

/** Reports a failure, announced at once, with a way out such as reloading what went stale. */
export function toastError(title: string, actionProps?: ComponentPropsWithoutRef<"button">) {
  toast.add({ type: "error", priority: "high", title, actionProps });
}
