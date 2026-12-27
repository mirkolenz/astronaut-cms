/** What React renders for the nodes without text of their own. The nodes only name these components. */
import { useTranslation } from "react-i18next";
import { Code, Image } from "lucide-react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { NodeKey } from "lexical";
import { $isImageNode } from "@/client/editor/nodes/image-node";
import { $isRawNode } from "@/client/editor/nodes/raw-node";
import { useNodeValue } from "@/client/editor/use-editor-value";
import { useAsset } from "@/client/queries/use-media";
import { mediaUrl } from "@/client/lib/media";
import { decodedUrl } from "@/shared/markdown-images";

/**
 * An image of a media library. Any other shows as its text alone, since loading
 * it would reach whatever host the content names, before anyone reviewed it.
 */
export function ImageView({ nodeKey }: { nodeKey: NodeKey }) {
  const [editor] = useLexicalComposerContext();
  const image = useNodeValue(editor, nodeKey, (node) =>
    $isImageNode(node) ? node.getImage() : undefined,
  );
  const asset = useAsset(image && decodedUrl(image.src));

  if (!image) return null;

  return asset ? (
    <img
      src={mediaUrl(asset.library, asset.file)}
      alt={image.alt || image.src}
      title={image.title}
      className="max-h-96 rounded-xl"
    />
  ) : (
    <span className="inline-flex max-w-full items-center gap-2 rounded-xl border border-dashed px-3 py-2 text-sm text-muted-foreground">
      <Image className="size-4 shrink-0" />
      <span className="truncate">{image.alt || image.src}</span>
    </span>
  );
}

/** Content the editor cannot represent, shown as its source. */
export function RawView({ nodeKey }: { nodeKey: NodeKey }) {
  const { t } = useTranslation();
  const [editor] = useLexicalComposerContext();
  const raw = useNodeValue(editor, nodeKey, (node) =>
    $isRawNode(node) ? { source: node.getSource(), isInline: node.isInline() } : undefined,
  );

  if (!raw) return null;

  const hint = t(($) => $.editors.sourceOnly);

  return raw.isInline ? (
    <span title={hint} className="rounded-md bg-muted px-1 font-mono text-xs text-muted-foreground">
      {raw.source}
    </span>
  ) : (
    <div className="not-prose flex gap-2 rounded-2xl border border-dashed p-3 text-sm text-muted-foreground">
      <Code className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <pre className="overflow-x-auto font-mono text-xs/5">{raw.source}</pre>
        <p className="text-xs">{hint}</p>
      </div>
    </div>
  );
}
