import { useState } from "react";
import { cn } from "cn";
import type { RichTextMode } from "@/shared/field-schema";
import { TEXT_BLOCK_TYPES, type TextBlockType } from "@/client/editor/block-types";
import { RichTextField } from "@/client/editor/editor";
import { TextToolbar } from "@/client/editor/text-toolbar";
import { SourceView } from "@/client/components/editors/source-view";

// What the schema of a field takes.
const BLOCK_TYPES: Record<RichTextMode, readonly TextBlockType[]> = {
  inline: [],
  block: TEXT_BLOCK_TYPES.filter((type) => type !== "check" && type !== "code"),
};

interface Props {
  mode: RichTextMode;
  label?: string;
  value: string;
  onChange: (value: string) => void;
}

export function RichTextEditor({ mode, label = "", value, onChange }: Props) {
  // A text without a reading, which stays as its source while the user repairs it.
  const [failed, setFailed] = useState<{ value: string; message: string }>();

  if (failed?.value === value)
    return (
      <SourceView
        label={label}
        value={value}
        error={failed.message}
        onChange={(text) => {
          setFailed({ ...failed, value: text });
          onChange(text);
        }}
        onLeave={() => setFailed(undefined)}
      />
    );

  if (failed) setFailed(undefined);

  return (
    <RichTextField
      mode={mode}
      label={label}
      value={value}
      onChange={onChange}
      onError={(message) => setFailed({ value, message })}
      className={cn(
        "prose prose-sm max-w-none rounded-2xl border border-transparent bg-input/50 px-3 py-2 transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 dark:prose-invert [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        mode === "block" && "min-h-28",
      )}
    >
      <TextToolbar types={BLOCK_TYPES[mode]} />
    </RichTextField>
  );
}
