import { Skeleton } from "@/client/components/ui/skeleton";

/** The fields or the text of an editor while they load. */
export function EditorSkeleton() {
  return <Skeleton className="h-64 rounded-2xl" />;
}
