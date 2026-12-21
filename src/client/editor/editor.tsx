/** The editors as React mounts them, with nothing of their own but the text. Their chrome comes as `children`. */
import { useEffectEvent, useLayoutEffect, type KeyboardEvent, type ReactNode } from "react";
import type { AnyLexicalExtension } from "lexical";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalExtensionComposer } from "@lexical/react/LexicalExtensionComposer";
import { useExtensionDependency } from "@lexical/react/useExtensionComponent";
import type { RichTextMode } from "@/shared/field-schema";
import { bodyExtensions, fieldExtensions } from "@/client/editor/extensions";
import type { BodyFormat } from "@/client/editor/markdown";
import { MarkdownSourceExtension } from "@/client/editor/markdown-source";
import { ComponentHeaders } from "@/client/editor/component-headers";

interface ValueProps {
  value: string;
  onChange: (value: string) => void;
  /** Called with why a `value` has no reading. */
  onError: (message: string) => void;
}

interface EditorProps {
  /** What the editor is called, for assistive technology. */
  label: string;
  className?: string;
  children?: ReactNode;
}

// The editor's own chords, such as bold, stay in it, rather than also toggling the sidebar.
function keepChords(event: KeyboardEvent): void {
  if (event.defaultPrevented && (event.metaKey || event.ctrlKey)) event.stopPropagation();
}

function Editor({
  label,
  className,
  children,
  extension,
}: EditorProps & { extension: AnyLexicalExtension }) {
  return (
    <LexicalExtensionComposer extension={extension} contentEditable={null}>
      <ContentEditable aria-label={label} className={className} onKeyDown={keepChords} />
      {children}
    </LexicalExtensionComposer>
  );
}

function ValuePlugin({ value, onChange, onError }: ValueProps) {
  const { load, registerChange } = useExtensionDependency(MarkdownSourceExtension).output;
  const onEdit = useEffectEvent(onChange);
  const onFailure = useEffectEvent(onError);

  useLayoutEffect(() => {
    const message = load(value);

    if (message !== undefined) onFailure(message);
  }, [load, value]);

  useLayoutEffect(() => registerChange((next) => onEdit(next)), [registerChange]);

  return null;
}

/** The editor of an entry's body, which holds the content itself. */
export function BodyEditor({ format, children, ...props }: EditorProps & { format: BodyFormat }) {
  return (
    <Editor key={format} extension={bodyExtensions[format]} {...props}>
      {format === "mdx" && <ComponentHeaders />}
      {children}
    </Editor>
  );
}

/** The editor of a rich-text field, whose changes the form takes into the history. */
export function RichTextField({
  mode,
  label,
  className,
  children,
  ...props
}: EditorProps & ValueProps & { mode: RichTextMode }) {
  return (
    <Editor key={mode} extension={fieldExtensions[mode]} label={label} className={className}>
      <ValuePlugin {...props} />
      {children}
    </Editor>
  );
}
