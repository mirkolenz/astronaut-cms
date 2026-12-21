import {
  memo,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { Code } from "lucide-react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useExtensionDependency } from "@lexical/react/useExtensionComponent";
import { $getRoot, $getSelection } from "lexical";
import { BlockHandle, DropIndicator } from "@/client/editor/block-handle";
import { TEXT_BLOCK_TYPES } from "@/client/editor/block-types";
import { $isEmptyLine } from "@/client/editor/blocks";
import { useCanvasDrop } from "@/client/editor/drag";
import { BodyEditor } from "@/client/editor/editor";
import { ImageDrop, Images } from "@/client/editor/images";
import type { BodyFormat } from "@/client/editor/markdown";
import {
  $getSource,
  MarkdownSourceExtension,
  showSource,
  typeSource,
  type MarkdownSource,
} from "@/client/editor/markdown-source";
import { $takesBlocks } from "@/client/editor/placement";
import { TableControls } from "@/client/editor/table-controls";
import { TextToolbar } from "@/client/editor/text-toolbar";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { usePageStore } from "@/client/stores/page-store";
import { registerBodyEditor } from "@/client/stores/inspector-store";
import { ActionsMenu } from "@/client/components/actions-menu";
import { SourceView } from "@/client/components/editors/source-view";
import { DropdownMenuItem } from "@/client/components/ui/dropdown-menu";
import { useSidebar } from "@/client/components/ui/sidebar";

/** The way from the page to the body, whose content its editor alone has. */
export interface BodyHandle extends Pick<MarkdownSource, "save"> {
  /** Shows a stored body in place of the edits, unless it is the one there. */
  open: (value: string) => void;
}

/** The body of an entry, edited as blocks, or as its source where they cannot be read. */
export const Body = memo(function Body({
  ref,
  format,
  dropSession,
}: {
  dropSession: number;
  ref: Ref<BodyHandle>;
  format: BodyFormat;
}) {
  const { t } = useTranslation();
  const dropRef = useCanvasDrop();
  const hint: CSSProperties & Record<"--line-hint", string> = {
    "--line-hint": JSON.stringify(t(($) => $.editors.emptyLine)),
  };

  return (
    <div ref={dropRef} style={hint} className="relative">
      <BodyEditor
        format={format}
        label={t(($) => $.editors.body)}
        // No ligatures, so `-->` shows the characters it is rather than an arrow.
        className="prose min-h-48 max-w-none rounded-md border border-input py-3 ps-8 pe-8 shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 [font-variant-ligatures:none] has-[~[data-source-view]]:hidden sm:ps-14 dark:prose-invert"
      >
        {/* Discarding edits detaches pending insertions while library uploads finish. */}
        <ImageDrop key={dropSession} />
        <BodyView ref={ref} />
      </BodyEditor>
    </div>
  );
});

function BodyView({ ref }: { ref: Ref<BodyHandle> }) {
  const { t } = useTranslation();
  const [editor] = useLexicalComposerContext();
  const { apply, check, load, read, save } = useExtensionDependency(MarkdownSourceExtension).output;
  // Whether the source has no reading, be it that of the body itself or a text typed since.
  const [hasFailed, setFailed] = useState(false);
  const { isMobile } = useSidebar();
  const source = useEditorValue(editor, $getSource);
  const isVisual = source === undefined;
  const isUploading = usePageStore((state) => state.isUploading);

  useImperativeHandle(
    ref,
    () => ({
      save,
      open(value) {
        if (load(value) !== undefined) setFailed(true);
      },
    }),
    [load, save],
  );

  // The inspector covers the text as a drawer, so there it opens by the header of a component alone.
  useEffect(
    () => (isVisual ? registerBodyEditor(editor, !isMobile) : undefined),
    [editor, isVisual, isMobile],
  );

  const textarea = useRef<HTMLTextAreaElement>(null);
  const wasVisual = useRef(isVisual);

  // The focus goes along to the other view, also by an undo, unless it is elsewhere
  // on the page or the source shows by itself.
  useLayoutEffect(() => {
    if (wasVisual.current === isVisual) return;

    wasVisual.current = isVisual;

    const { activeElement, body } = document;

    if (hasFailed && !isVisual) return;
    if (activeElement !== body && activeElement !== editor.getRootElement()) return;

    if (isVisual) editor.focus(undefined, { defaultSelection: "rootStart" });
    else textarea.current?.focus();
  }, [editor, hasFailed, isVisual]);

  if (!isVisual)
    return (
      <SourceView
        ref={textarea}
        label={t(($) => $.editors.body)}
        value={source}
        // It follows the text, so it is gone once that is repaired.
        error={hasFailed ? check(source) : undefined}
        onChange={(text) => typeSource(editor, text)}
        onLeave={() => setFailed(apply() !== undefined)}
      />
    );

  return (
    <>
      <ActionsMenu variant="ghost" size="icon-sm" className="absolute end-1 top-1 z-10">
        <DropdownMenuItem
          // An image on its way has its place among the blocks.
          disabled={isUploading}
          onClick={() => {
            setFailed(false);
            showSource(editor, read());
          }}
        >
          <Code />
          {t(($) => $.editors.editSource)}
        </DropdownMenuItem>
      </ActionsMenu>
      <BlockHandle />
      <DropIndicator />
      <CaretLine />
      <TextToolbar types={TEXT_BLOCK_TYPES} />
      <TableControls />
      <Images />
    </>
  );
}

// Marks the empty line the caret is in or that is all there is, which then says what to do in it.
function CaretLine() {
  const [editor] = useLexicalComposerContext();
  const key = useEditorValue(editor, () => {
    const [first, second] = $getRoot().getChildren();
    const node = $isEmptyLine(first) && !second ? first : $getSelection()?.getNodes()[0];

    return $isEmptyLine(node) && $takesBlocks(node.getParent()) ? node.getKey() : undefined;
  });

  useLayoutEffect(() => {
    const line = key && editor.getElementByKey(key);

    if (!line) return undefined;

    line.dataset.caretLine = "";

    return () => {
      delete line.dataset.caretLine;
    };
  }, [editor, key]);

  return null;
}
