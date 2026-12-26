/** The images of the body: picked from the media, dropped or pasted as files, and what a click on one offers. */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImageUp, Trash2 } from "lucide-react";
import { toMarkdown } from "mdast-util-to-markdown";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { DRAG_DROP_PASTE } from "@lexical/rich-text";
import {
  $getNodeByKey,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  $setSelection,
  COMMAND_PRIORITY_LOW,
  DROP_COMMAND,
  mergeRegister,
  type LexicalEditor,
  type NodeKey,
} from "lexical";
import {
  markdownImageUrl,
  mediaKind,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import { encodedUrl } from "@/shared/markdown-images";
import { insertBlock, removeBlock, updateImage } from "@/client/editor/actions";
import { $isEmptyLine } from "@/client/editor/blocks";
import { Floating } from "@/client/editor/floating";
import { $dropTarget, placeImages } from "@/client/editor/image-drop";
import { InsertMenu } from "@/client/editor/insert-menu";
import { $getSource, typeSource } from "@/client/editor/markdown-source";
import { $createImageNode, $isImageNode } from "@/client/editor/nodes/image-node";
import { $blockAround } from "@/client/editor/placement";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { useMediaUpload } from "@/client/hooks/use-media-upload";
import { config } from "@/client/lib/config";
import { useEntryContext } from "@/client/lib/entry-context";
import { usePageStore } from "@/client/stores/page-store";
import { IconButton } from "@/client/components/icon-button";
import { MediaPickerDialog } from "@/client/components/media-picker-dialog";
import { toastError } from "@/client/components/toast";
import { Button } from "@/client/components/ui/button";
import { Input } from "@/client/components/ui/input";

// Writes where an image is as the Markdown of the entry refers to it.
function useImageSrc(): (location: MediaLocation) => string {
  const entryFile = useEntryContext();

  return (location) => encodedUrl(markdownImageUrl(location, config.media, entryFile));
}

/** The insert menu with all that puts an image into the body. */
export function Images() {
  const [editor] = useLexicalComposerContext();
  const srcOf = useImageSrc();
  // What the picked image is for, a new one or that of a node.
  const [picking, setPicking] = useState<{ replaces?: NodeKey }>();

  return (
    <>
      <InsertMenu pickImage={() => setPicking({})} />
      <ImagePopover
        editor={editor}
        isPicking={picking !== undefined}
        onReplace={(replaces) => setPicking({ replaces })}
      />
      <MediaPickerDialog
        open={picking !== undefined}
        kind="image"
        onSelect={(location) => {
          const src = srcOf(location);

          if (picking?.replaces) updateImage(editor, picking.replaces, { src });
          else
            revealImage(
              editor,
              insertBlock(editor, () => $createImageNode({ src })),
            );

          setPicking(undefined);
        }}
        onCancel={() => setPicking(undefined)}
      />
    </>
  );
}

// Scrolls to a new image once it has loaded, since it has no height before.
function revealImage(editor: LexicalEditor, key: NodeKey | undefined): void {
  const element = key === undefined ? null : editor.getElementByKey(key);

  // Captured, since the event does not bubble.
  element?.addEventListener(
    "load",
    () => element.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    { capture: true, once: true },
  );
}

/** The library the media picker opens with too. */
const library: MediaLibraryId = "repo";

/**
 * Uploads the images dropped or pasted, and puts them where they landed once
 * they are there, or at the end of the source where that is open by then.
 */
export function ImageDrop() {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const srcOf = useImageSrc();
  const upload = useMediaUpload(library);

  const landed = useRef(new Map<NodeKey, number>());
  const target = useRef<NodeKey>(undefined);

  const onFiles = useEffectEvent((files: File[]) => {
    const images = files.filter((file) => mediaKind(file.name) === "image");
    const selection = $getSelection()?.clone() ?? null;
    const focused = document.activeElement;
    const place = selection?.getNodes()[0];
    const block = place ? $blockAround(place) : null;
    const at = target.current ?? block?.getKey();
    const order = performance.now();

    target.current = undefined;

    const insert = (paths: string[]) => {
      const sources = paths.map((path) => srcOf({ library, path }));
      const text = editor.read("latest", $getSource);

      if (text !== undefined) {
        const images = toMarkdown({
          type: "root",
          children: sources.map((url) => ({
            type: "paragraph",
            children: [{ type: "image", url }],
          })),
        });

        typeSource(editor, `${text.trimEnd()}\n\n${images}`);

        return;
      }

      // Whoever has moved on by now, or is within a text, keeps the caret.
      const { isWaiting, isInText } = editor.read(() => {
        const current = $getSelection();

        return {
          isWaiting:
            document.activeElement === focused && (current?.is(selection) ?? selection === null),
          isInText:
            $isRangeSelection(current) && at !== undefined && !$isEmptyLine($getNodeByKey(at)),
        };
      });
      const image = placeImages(editor, sources, {
        at,
        order,
        landed: landed.current,
        selects: isWaiting && !isInText,
      });

      if (isWaiting) revealImage(editor, image);
    };

    if (images.length < files.length) toastError(t(($) => $.editors.imagesOnly));

    if (images.length > 0) void upload.add(images, "", { keepBoth: true, onSent: insert });

    return true;
  });

  useEffect(
    () =>
      mergeRegister(
        // Lexical sets the caret where the files were dropped, which may be in the block after it.
        editor.registerCommand(
          DROP_COMMAND,
          (event) => {
            target.current = event.dataTransfer?.files.length ? $dropTarget(event) : undefined;

            return false;
          },
          COMMAND_PRIORITY_LOW,
        ),
        editor.registerCommand(DRAG_DROP_PASTE, (files) => onFiles(files), COMMAND_PRIORITY_LOW),
      ),
    [editor],
  );

  const isUploading = upload.status !== "idle";

  useEffect(() => {
    usePageStore.setState({ isUploading });

    return () => usePageStore.setState({ isUploading: false });
  }, [isUploading]);

  return null;
}

function ImagePopover({
  editor,
  isPicking,
  onReplace,
}: {
  editor: LexicalEditor;
  /** Whether the media picker is open, where a click leaves the image selected. */
  isPicking: boolean;
  onReplace: (key: NodeKey) => void;
}) {
  const { t } = useTranslation();
  const selected = useEditorValue(editor, () => {
    const selection = $getSelection();
    const [node] = $isNodeSelection(selection) ? selection.getNodes() : [];

    return $isImageNode(node) ? { nodeKey: node.getKey(), image: node.getImage() } : undefined;
  });

  if (!selected) return null;

  const { nodeKey, image } = selected;

  return (
    <Floating
      key={nodeKey}
      // Open for as long as the image is selected.
      onOpenChange={(_, { reason }) => {
        if (isPicking) return;

        const isDone = reason === "escape-key";

        editor.update(() => {
          if (isDone) $getNodeByKey(nodeKey)?.selectNext();
          else $setSelection(null);
        });

        if (isDone) editor.focus();
      }}
      anchor={() => editor.getElementByKey(nodeKey)}
      className="flex items-center gap-1"
    >
      <Input
        value={image.alt}
        placeholder={t(($) => $.editors.altText)}
        aria-label={t(($) => $.editors.altText)}
        data-page-history
        onChange={(event) => updateImage(editor, nodeKey, { alt: event.target.value })}
        className="h-8 w-40 sm:w-56"
      />
      <Button variant="ghost" size="sm" onClick={() => onReplace(nodeKey)}>
        <ImageUp />
        {t(($) => $.common.replace)}
      </Button>
      <IconButton
        size="icon-sm"
        label={t(($) => $.common.remove)}
        onClick={() => {
          removeBlock(editor, nodeKey);
          editor.focus();
        }}
      >
        <Trash2 />
      </IconButton>
    </Floating>
  );
}
