import { toast as sonnerToast } from "sonner";

export { Toaster } from "@/client/components/ui/sonner";

/** A way out a toast offers, such as reloading what went stale. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

export function toast(
  message: string,
  type: "success" | "error" | "info" = "info",
  action?: ToastAction,
) {
  sonnerToast[type](message, action && { action });
}

export function toastError(message: string, action?: ToastAction) {
  toast(message, "error", action);
}
