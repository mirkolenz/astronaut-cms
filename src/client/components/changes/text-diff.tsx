import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { diffRows, type Segment } from "@/client/lib/diff";
import { Button } from "@/client/components/ui/button";

const LINES = {
  same: { sign: "", color: "" },
  added: { sign: "+", color: "bg-green-500/10" },
  removed: { sign: "−", color: "bg-red-500/10" },
};

export function Segments({ segments, removed }: { segments: Segment[]; removed: boolean }) {
  const Mark = removed ? "del" : "ins";

  return segments.map(({ text, changed }, index) =>
    changed ? (
      <Mark key={index} className={removed ? "bg-red-500/20" : "bg-green-500/20"}>
        {text}
      </Mark>
    ) : (
      text
    ),
  );
}

/** A unified diff showing the changed lines in their context, or on demand the whole text. */
export function TextDiff({
  before,
  after,
  className,
}: {
  before: string;
  after: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [whole, setWhole] = useState(false);
  const rows = useMemo(() => diffRows(before, after, whole), [before, after, whole]);

  // Rows ignore line endings, so texts differing in nothing else would look unchanged.
  if (before !== after && rows.every(({ type }) => type === "same" || type === "gap")) {
    return <p className="text-sm text-muted-foreground">{t(($) => $.changes.lineEndings)}</p>;
  }

  if (!rows.length) {
    return <p className="text-sm text-muted-foreground">{t(($) => $.changes.blank)}</p>;
  }

  return (
    <div className="space-y-1">
      {(whole || rows.some((row) => row.type === "gap")) && (
        <Button size="sm" variant="link" className="h-auto px-0" onClick={() => setWhole(!whole)}>
          {t(($) => (whole ? $.changes.showChanges : $.changes.showWhole))}
        </Button>
      )}
      <div
        className={cn(
          "max-h-128 overflow-auto rounded-lg bg-muted/50 py-2 text-sm whitespace-pre-wrap wrap-anywhere",
          className,
        )}
      >
        {rows.map((row, index) =>
          row.type === "gap" ? (
            <p key={index} className="px-7 py-1 text-xs text-muted-foreground select-none">
              {t(($) => $.changes.unchanged, { count: row.count })}
            </p>
          ) : (
            <div key={index} className={cn("flex min-h-lh gap-2 px-2", LINES[row.type].color)}>
              <span aria-hidden className="w-3 shrink-0 text-center select-none">
                {LINES[row.type].sign}
              </span>
              {row.type !== "same" && (
                <span className="sr-only">
                  {t(($) => (row.type === "added" ? $.changes.added : $.changes.deleted))}:
                </span>
              )}
              <span className="min-w-0 flex-1">
                <Segments segments={row.segments} removed={row.type === "removed"} />
              </span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}
