/** What the canvas shows of a component itself, next to the content Lexical renders. */
import { memo, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $isElementNode, mergeRegister, type LexicalEditor, type NodeKey } from "lexical";
import { addChild } from "@/client/editor/actions";
import { BlockMenuItems } from "@/client/editor/block-menu";
import {
  $getComponent,
  $isComponentNode,
  ComponentBlockNode,
  ComponentInlineNode,
  ComponentLeafNode,
  definitionOf,
  headerOf,
} from "@/client/editor/nodes/component-nodes";
import { $describeNode } from "@/client/editor/outline";
import { useNodeValue } from "@/client/editor/use-editor-value";
import { useIsSelected } from "@/client/stores/inspector-store";
import { imagesOf } from "@/client/lib/component-tree";
import { ActionsMenu } from "@/client/components/actions-menu";
import { AssetThumbnail } from "@/client/components/editors/asset-thumbnail";
import { AddChildMenu, MissingProps } from "@/client/components/editors/block-controls";

// A header shows no more images than this, enough to tell a block by them.
const HEADER_IMAGES = 6;

/** Renders the header of each component into the element its node keeps for it, which is all there is of one without content. */
export function ComponentHeaders() {
  const [editor] = useLexicalComposerContext();
  const [headers, setHeaders] = useState<ReadonlyMap<NodeKey, HTMLElement>>(new Map());

  useEffect(
    () =>
      mergeRegister(
        ...[ComponentBlockNode, ComponentInlineNode, ComponentLeafNode].map((klass) =>
          editor.registerMutationListener(klass, (mutations) => {
            setHeaders((current) => {
              const next = new Map(current);

              for (const [key, mutation] of mutations) {
                const dom = mutation === "destroyed" ? null : editor.getElementByKey(key);

                if (dom) next.set(key, klass === ComponentLeafNode ? dom : headerOf(dom));
                else next.delete(key);
              }

              // Unchanged, so the list of headers is not rendered anew with every keystroke.
              const same =
                next.size === current.size && [...next].every(([k, el]) => current.get(k) === el);

              return same ? current : next;
            });
          }),
        ),
      ),
    [editor],
  );

  return Array.from(headers, ([key, element]) =>
    createPortal(<ComponentHeader editor={editor} nodeKey={key} />, element, key),
  );
}

// Every edit of a component renders the list of headers anew, but only its own header changes.
const ComponentHeader = memo(function ComponentHeader({
  editor,
  nodeKey,
}: {
  editor: LexicalEditor;
  nodeKey: NodeKey;
}) {
  const { t } = useTranslation();
  const isSelected = useIsSelected(nodeKey);
  const shown = useNodeValue(editor, nodeKey, (node) => {
    const description = $describeNode(node);

    if (!$isComponentNode(node) || !description) return undefined;

    const component = $getComponent(node);

    return {
      ...description,
      component,
      images: imagesOf(definitionOf(component), component).slice(0, HEADER_IMAGES),
      isInline: node.isInline(),
      isEmpty: $isElementNode(node) && node.isEmpty(),
    };
  });

  if (!shown) return null;

  const {
    component,
    images,
    isInline,
    isEmpty,
    icon: Icon,
    label,
    summary,
    missing: labels = [],
  } = shown;
  const def = definitionOf(component);
  const missing = <MissingProps labels={labels} />;

  if (isInline)
    return (
      <span
        data-shown={isSelected || undefined}
        className="me-1 inline-flex items-center gap-1 align-baseline text-xs text-muted-foreground select-none"
      >
        <Icon className="size-3" />
        {label}
        {missing}
      </span>
    );

  const children = isEmpty && typeof def?.children === "object" ? def.children : undefined;

  return (
    <div data-shown={isSelected || undefined} className="not-prose text-sm select-none">
      <div data-component-row className="flex h-10 items-center gap-2 ps-3 pe-2">
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium">{label}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {def || component.name === null ? summary : t(($) => $.editors.unknownComponent)}
        </span>
        {images.length > 0 && (
          <span className="flex shrink-0 gap-1">
            {images.map((src, index) => (
              <AssetThumbnail key={index} src={src} className="size-7 rounded-md" />
            ))}
          </span>
        )}
        {missing}
        <ActionsMenu
          variant="ghost"
          size="icon-xs"
          label={t(($) => $.editors.actionsNamed, { label })}
        >
          <BlockMenuItems editor={editor} blockKey={nodeKey} />
        </ActionsMenu>
      </div>
      {children && (
        <div className="mx-3 mb-3 flex justify-center rounded-xl border border-dashed p-3">
          <AddChildMenu
            childDefs={children}
            onAdd={(name, child) => addChild(editor, nodeKey, name, child)}
          />
        </div>
      )}
    </div>
  );
});
