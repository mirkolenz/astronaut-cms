/** What floats beside the blocks of the canvas: the handle of one, and where a dragged one goes. */
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { GripVertical, Plus } from "lucide-react";
import { cn } from "cn";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getNearestNodeFromDOMNode,
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  registerEventListeners,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { $createComponent, insertBlock } from "@/client/editor/actions";
import { BlockMenuItems } from "@/client/editor/block-menu";
import { useBlockDrag, useDrop } from "@/client/editor/drag";
import { openInsertMenu } from "@/client/editor/insert-menu";
import { $structuredChildren } from "@/client/editor/nodes/component-nodes";
import { $describeNode, $standIn } from "@/client/editor/outline";
import { $movableAround } from "@/client/editor/placement";
import { useAnchor } from "@/client/editor/use-anchor";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { AddChildMenu } from "@/client/components/editors/block-controls";
import { IconButton } from "@/client/components/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";

// The element at a point, where the space left of a block belongs to it.
function elementAt(root: HTMLElement, { target, clientY }: PointerEvent): Element | null {
  if (!(target instanceof Element)) return null;

  const container = root.contains(target)
    ? target.closest("[data-component-content], [data-lexical-editor]")
    : root;

  if (!container || (container !== target && root.contains(target))) return target;

  const start = parseFloat(getComputedStyle(container).paddingInlineStart);

  return document.elementFromPoint(container.getBoundingClientRect().left + start + 1, clientY);
}

function $blockInfo(node: LexicalNode | null | undefined) {
  const description = node && $describeNode($standIn(node));

  return description
    ? {
        ...description,
        key: node.getKey(),
        parent: node.getParent()?.getKey(),
      }
    : undefined;
}

// Its menus are elsewhere on the page, and need it to stay while one is open.
const hasOpenMenu = (): boolean =>
  document.querySelector("[data-block-handle] [aria-expanded=true]") !== null;

// How far down the middle of the first line of a block is.
function firstLineMiddle(dom: HTMLElement): number {
  // A component has its own row first, before those of the components in it.
  const row = dom.querySelector("[data-component-row]");

  if (row) {
    const { top, height } = row.getBoundingClientRect();

    return top - dom.getBoundingClientRect().top + height / 2;
  }

  const { lineHeight, paddingTop } = getComputedStyle(dom);

  return parseFloat(paddingTop) + Math.min(parseFloat(lineHeight) || 28, dom.offsetHeight) / 2;
}

/**
 * The handle of the block under the pointer, or of the one with the selection,
 * which is what a touch screen and the keyboard reach.
 */
export function BlockHandle() {
  const [editor] = useLexicalComposerContext();
  const [hovered, setHovered] = useState<NodeKey>();
  const block = useEditorValue(editor, () => {
    const over = hovered === undefined ? null : $getNodeByKey(hovered);
    const selected = $getSelection()?.getNodes()[0];

    return $blockInfo(over ?? (selected && $movableAround(selected)));
  });

  const onMove = useEffectEvent((event: PointerEvent, root: HTMLElement) => {
    const { target, buttons, pointerType } = event;

    // It stays while it is dragged too.
    if (hasOpenMenu() || buttons > 0 || pointerType === "touch") return;
    if (target instanceof Element && target.closest("[data-block-handle]")) return;

    const element = elementAt(root, event);
    const key =
      element &&
      editor.read("latest", () => {
        const node = $getNearestNodeFromDOMNode(element);

        return node && $movableAround(node)?.getKey();
      });

    if (key) setHovered(key);
  });
  const onLeave = useEffectEvent(({ buttons }: PointerEvent) => {
    if (!hasOpenMenu() && buttons === 0) setHovered(undefined);
  });

  useEffect(
    () =>
      editor.registerRootListener((root) => {
        const canvas = root?.parentElement;

        if (!root || !canvas) return undefined;

        return registerEventListeners(canvas, {
          pointermove: (event) => onMove(event, root),
          pointerleave: (event) => onLeave(event),
        });
      }),
    [editor],
  );

  return block && <Handle editor={editor} block={block} />;
}

function Handle({
  editor,
  block,
}: {
  editor: LexicalEditor;
  block: NonNullable<ReturnType<typeof $blockInfo>>;
}) {
  const { key, label, icon, parent } = block;
  const { t } = useTranslation();
  const anchor = useAnchor(editor, key);
  const [line, setLine] = useState(0);
  const [open, setOpen] = useState(false);
  const isTurned = useRef(false);
  // The components that go next to it, where nothing else does.
  const siblings =
    parent && editor.read("latest", () => $structuredChildren($getNodeByKey(parent)));
  const grip = useRef<HTMLButtonElement>(null);

  useBlockDrag(grip, { key, label, icon }, { opensMenu: true });

  const insertLabel = t(($) => $.editors.insertBelow);

  // The block is the same object until what it says changes, which may move its first line.
  useLayoutEffect(() => {
    const dom = editor.getElementByKey(key);

    if (dom) setLine(firstLineMiddle(dom));
  }, [editor, key, block]);

  return (
    <div
      data-block-handle
      style={{ ...anchor, top: `calc(anchor(top) + ${line}px)` }}
      // Stacked, so the gutter beside a block stays narrow.
      className="absolute right-[anchor(left)] flex -translate-y-1/2 flex-col-reverse pe-1 text-muted-foreground pointer-coarse:gap-2"
    >
      {siblings ? (
        // Among components alone there is no line to type in, so it adds one of them.
        <AddChildMenu
          childDefs={siblings}
          iconLabel={insertLabel}
          onAdd={(name, def) => insertBlock(editor, () => $createComponent(name, def), key)}
        />
      ) : (
        <IconButton label={insertLabel} onClick={() => openInsertMenu(editor, key)}>
          <Plus />
        </IconButton>
      )}
      <DropdownMenu
        open={open}
        // The grip opens on a click, as pressing it may start to drag.
        onOpenChange={(next, { reason }) => {
          if (reason !== "trigger-press") setOpen(next);
        }}
      >
        <DropdownMenuTrigger
          render={
            <IconButton
              ref={grip}
              label={t(($) => $.editors.blockActions)}
              className="cursor-grab touch-none"
              onClick={() => {
                isTurned.current = false;
                setOpen(!open);
              }}
            />
          }
        >
          <GripVertical />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          finalFocus={(type) => {
            const selection = editor.read("latest", $getSelection);

            // A key goes back to the grip, and a pointer or a new type to the caret, for typing on.
            if ((type === "keyboard" && !isTurned.current) || !$isRangeSelection(selection))
              return true;

            editor.update(() => $setSelection(selection.clone()));

            return editor.getRootElement();
          }}
        >
          <BlockMenuItems editor={editor} blockKey={key} isTurned={isTurned} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Where the dragged block goes: a line between two blocks, or the one it goes into. */
export function DropIndicator() {
  const [editor] = useLexicalComposerContext();
  const drop = useDrop();
  const anchor = useAnchor(editor, drop?.key);

  if (!drop) return null;

  const { place } = drop;

  return (
    <div
      style={anchor}
      className={cn(
        "pointer-events-none absolute",
        place === "inside"
          ? "inset-[anchor(inside)] rounded-2xl bg-brand/10 ring-2 ring-brand"
          : "inset-x-[anchor(inside)] h-0.5 rounded-full bg-brand",
        place === "before" && "bottom-[calc(anchor(top)+3px)]",
        place === "after" && "top-[calc(anchor(bottom)+3px)]",
      )}
    />
  );
}
