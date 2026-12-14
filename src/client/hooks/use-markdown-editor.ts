import { useLayoutEffect, useRef } from "react";
import i18n from "i18next";
import type { MDXEditorMethods, MDXEditorProps, Translation } from "@mdxeditor/editor";

const MARKDOWN_STYLE: MDXEditorProps["toMarkdownOptions"] = {
  bullet: "-",
  emphasis: "_",
  strong: "*",
  rule: "-",
  listItemIndent: "one",
};

/** MDXEditor's labels in the admin's language, by its own keys. */
const translation: Translation = (key, defaultValue, interpolations = {}) => {
  const language = i18n.resolvedLanguage ?? "en";
  const label: unknown = i18n.getResource(language, "translation", `mdxEditor.${key}`);

  return i18n.services.interpolator.interpolate(
    typeof label === "string" ? label : defaultValue,
    interpolations,
    language,
    {},
  );
};

/** Only replace the editor contents on external changes, such as undo or clearing a field. */
export function useMarkdownEditor(markdown: string, onChange: (value: string) => void) {
  const ref = useRef<MDXEditorMethods>(null);
  const previous = useRef(markdown);

  useLayoutEffect(() => {
    if (previous.current === markdown) return;

    previous.current = markdown;
    ref.current?.setMarkdown(markdown);
  }, [markdown]);

  function handleChange(value: string, initial: boolean) {
    if (initial) return;

    previous.current = value;
    onChange(value);
  }

  return { ref, markdown, onChange: handleChange, toMarkdownOptions: MARKDOWN_STYLE, translation };
}
