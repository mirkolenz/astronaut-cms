import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownEditor } from "@/client/hooks/use-markdown-editor";
import {
  $isLineBreakNode,
  COMMAND_PRIORITY_HIGH,
  FORMAT_TEXT_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
  mergeRegister,
  type LexicalEditor,
} from "lexical";
import {
  MDXEditor,
  addExportVisitor$,
  createRootEditorSubscription$,
  realmPlugin,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  linkPlugin,
  linkDialogPlugin,
  toolbarPlugin,
  BlockTypeSelect,
  BoldItalicUnderlineToggles,
  CodeToggle,
  CreateLink,
  ListsToggle,
} from "@mdxeditor/editor";
import { isAllowedLink } from "@/shared/links";
import type { RichTextMode } from "@/shared/field-schema";
import { undo, redo } from "@/client/stores/form-store";
import { Button } from "@/client/components/ui/button";
import { Textarea } from "@/client/components/ui/textarea";

interface Props {
  mode: RichTextMode;
  label?: string;
  value: string;
  onChange: (value: string) => void;
}

/** Preserve the source while the user repairs Markdown the visual editor could not import. */
export function RichTextSource({
  label,
  value,
  onChange,
  setFailedValue,
}: Omit<Props, "mode"> & { setFailedValue: (text: string | undefined) => void }) {
  const { t } = useTranslation();

  return (
    <div className="space-y-2">
      <Textarea
        aria-label={label}
        data-page-history
        value={value}
        onChange={(event) => {
          setFailedValue(event.target.value);
          onChange(event.target.value);
        }}
      />
      <Button type="button" variant="outline" size="sm" onClick={() => setFailedValue(undefined)}>
        {t(($) => $.editors.retryVisual)}
      </Button>
    </div>
  );
}

export function RichTextEditor(props: Props) {
  const [failedValue, setFailedValue] = useState<string>();

  if (failedValue === props.value) {
    return <RichTextSource {...props} setFailedValue={setFailedValue} />;
  }

  if (failedValue !== undefined) setFailedValue(undefined);

  return <VisualEditor {...props} onError={() => setFailedValue(props.value)} />;
}

function VisualEditor({ mode, label, value, onChange, onError }: Props & { onError: () => void }) {
  const editor = useMarkdownEditor(value, onChange);
  const block = mode === "block";

  const plugins = useMemo(
    () => [
      ...(block ? [headingsPlugin(), listsPlugin(), quotePlugin()] : []),
      linkPlugin({ validateUrl: isAllowedLink, disableAutoLink: true }),
      linkDialogPlugin(),
      toolbarPlugin({
        toolbarClassName: "flex-wrap",
        toolbarContents: () => (
          <>
            <BoldItalicUnderlineToggles options={["Bold", "Italic"]} />
            <CodeToggle />
            <CreateLink />
            {block && <ListsToggle options={["bullet", "number"]} />}
            {block && <BlockTypeSelect />}
          </>
        ),
      }),
      realmPlugin({
        init(realm) {
          realm.pub(addExportVisitor$, {
            testLexicalNode: $isLineBreakNode,
            visitLexicalNode: ({ mdastParent, actions }) => {
              actions.appendToParent(mdastParent, { type: "break" });
            },
            priority: 1,
          });
          realm.pub(createRootEditorSubscription$, (root: LexicalEditor) =>
            mergeRegister(
              root.registerRootListener((element) => {
                if (label) element?.setAttribute("aria-label", label);
              }),
              root.registerCommand(
                FORMAT_TEXT_COMMAND,
                (format) => format !== "bold" && format !== "italic" && format !== "code",
                COMMAND_PRIORITY_HIGH,
              ),
              root.registerCommand(UNDO_COMMAND, undo, COMMAND_PRIORITY_HIGH),
              root.registerCommand(REDO_COMMAND, redo, COMMAND_PRIORITY_HIGH),
              root.registerCommand(
                INSERT_PARAGRAPH_COMMAND,
                () => !block && root.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false),
                COMMAND_PRIORITY_HIGH,
              ),
            ),
          );
        },
      })(),
    ],
    [block, label],
  );

  return (
    <MDXEditor
      {...editor}
      onError={onError}
      suppressHtmlProcessing
      suppressSharedHistory
      plugins={plugins}
      contentEditableClassName={
        block
          ? "prose dark:prose-invert min-h-28 max-w-none p-3"
          : "prose dark:prose-invert max-w-none p-2"
      }
    />
  );
}
