import { useLayoutEffect, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ErrorBanner } from "@/client/components/error-banner";
import { Button } from "@/client/components/ui/button";
import { Textarea } from "@/client/components/ui/textarea";

/** A text as its source, also to repair what the visual editor cannot read for the reason in `error`. */
export function SourceView({
  ref,
  label,
  value,
  error,
  onChange,
  onLeave,
}: {
  ref?: RefObject<HTMLTextAreaElement | null>;
  label?: string;
  value: string;
  error?: string;
  onChange: (value: string) => void;
  /** Where nothing else switches back to the visual editor. */
  onLeave?: () => void;
}) {
  const { t } = useTranslation();
  const own = useRef<HTMLTextAreaElement>(null);
  const textarea = ref ?? own;
  const shown = useRef(value);

  // After an undo or redo, the caret goes to the end of what changed.
  useLayoutEffect(() => {
    const before = shown.current;

    shown.current = value;

    if (value === before || textarea.current !== document.activeElement) return;

    const shorter = Math.min(before.length, value.length);
    let start = 0;
    let end = 0;

    while (start < shorter && before[start] === value[start]) start++;
    while (end < shorter - start && before.at(-1 - end) === value.at(-1 - end)) end++;

    textarea.current?.setSelectionRange(value.length - end, value.length - end);
  }, [textarea, value]);

  return (
    <div data-source-view className="space-y-3">
      {error && <ErrorBanner title={t(($) => $.editors.sourceFailed)}>{error}</ErrorBanner>}
      {onLeave && (
        <Button type="button" variant="outline" size="sm" onClick={onLeave}>
          {t(($) => $.editors.visualEditor)}
        </Button>
      )}
      <Textarea
        ref={textarea}
        aria-label={label}
        data-page-history
        value={value}
        spellCheck={false}
        onChange={(event) => {
          shown.current = event.target.value;
          onChange(event.target.value);
        }}
        className="min-h-28 font-mono text-sm"
      />
    </div>
  );
}
