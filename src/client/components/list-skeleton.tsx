import { Skeleton } from "@/client/components/ui/skeleton";

/** A list page while its data loads. */
export function ListSkeleton() {
  return (
    <div className="space-y-1">
      {[1, 2, 3, 4].map((i) => (
        <Skeleton key={i} className="h-13 rounded-2xl" />
      ))}
    </div>
  );
}
