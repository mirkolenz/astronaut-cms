/**
 * The one drag layer of the body's blocks, around the canvas and the outline.
 * Both find the place for a block by the same rule and leave moving it to the
 * provider. dnd-kit only ever moves the overlay, never what Lexical renders.
 */
import { useEffect, useId, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { pointerIntersection } from "@dnd-kit/collision";
import { AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom";
import {
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  type UseDroppableInput,
} from "@dnd-kit/react";
import {
  $getNodeByKey,
  $getRoot,
  type ElementNode,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { moveBlock } from "@/client/editor/actions";
import { $isEmptyLine } from "@/client/editor/blocks";
import { contentOf, ComponentBlockNode } from "@/client/editor/nodes/component-nodes";
import type { BlockInfo } from "@/client/editor/outline";
import { $canMoveTo, $isContainer, $movableOf, type Place } from "@/client/editor/placement";
import { dragAccessibility } from "@/client/lib/drag-accessibility";
import { getBodyEditor } from "@/client/stores/inspector-store";

/** Where the dragged block goes once it is dropped. */
export interface Drop {
  key: NodeKey;
  place: Place;
  /** What the target is called, for one the keyboard reaches. */
  label?: string;
}

/** What is dragged, as its preview shows it. */
type DraggedBlock = Pick<BlockInfo, "key" | "icon" | "label">;

const useDropStore = create<{
  drop: Drop | null;
  /** The block whose handle has the focus, which a move or its undo takes along. */
  focused: NodeKey | null;
}>()(() => ({ drop: null, focused: null }));

/** Where the dragged block would go right now, to show it there. */
export const useDrop = (): Drop | null => useDropStore((state) => state.drop);

function setDrop(drop: Drop | null): void {
  if (!shallow(drop, useDropStore.getState().drop)) useDropStore.setState({ drop });
}

// A handle may open a menu by a click, so only moving it starts a drag.
const pointerSensor = PointerSensor.configure({
  activationConstraints: ({ pointerType }) => [
    pointerType === "touch"
      ? new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })
      : new PointerActivationConstraints.Distance({ value: 4 }),
  ],
});

// Each press goes on by just over a third of a row of the outline, which has a place before,
// in and after its block, so three go past the middle of the next one.
const keyboardSensor = KeyboardSensor.configure({ offset: 10.7 });

/** The drag context of the canvas and the inspector, of which a page has one. */
export function BlockDragProvider({ children }: { children: ReactNode }) {
  return (
    <DragDropProvider<DraggedBlock>
      sensors={[pointerSensor, keyboardSensor]}
      // Without those that style every element of the page for as long as something is dragged.
      plugins={[AutoScroller, Feedback, dragAccessibility]}
      onCollision={({ collisions: [collision] }) => setDrop(collision?.data?.drop ?? null)}
      onDragEnd={({ canceled, operation: { source } }) => {
        const editor = getBodyEditor();
        const { drop } = useDropStore.getState();

        setDrop(null);

        if (!editor || !source || !drop || canceled) return;

        moveBlock(editor, source.data.key, drop.key, drop.place);
      }}
    >
      {children}
      <DropStatus />
      {/* The overlay starts at the size of the handle. */}
      <DragOverlay<DraggedBlock, Draggable> dropAnimation={null} className="pointer-events-none">
        {({ data: { icon: Icon, label } }) => (
          <div className="flex w-max max-w-64 items-center gap-2 rounded-2xl bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/5 dark:ring-foreground/10">
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{label}</span>
          </div>
        )}
      </DragOverlay>
    </DragDropProvider>
  );
}

type Draggable = ReturnType<typeof useDraggable<DraggedBlock>>["draggable"];

// Tells a screen reader where the block goes, as dragging by the keyboard changes it.
function DropStatus() {
  const { t } = useTranslation();
  const drop = useDrop();

  return (
    <p role="status" className="sr-only">
      {drop?.label && t(($) => $.drag[drop.place], { label: drop.label })}
    </p>
  );
}

/**
 * Makes an element the handle a block is dragged by. One that `opensMenu`
 * leaves the keys to that, and the keyboard moves the block by the menu.
 */
export function useBlockDrag(
  element: RefObject<HTMLElement | null>,
  block: DraggedBlock,
  { opensMenu = false } = {},
): void {
  useDraggable<DraggedBlock>({
    id: useId(),
    element,
    data: block,
    sensors: opensMenu ? [pointerSensor] : undefined,
  });
}

/** Keeps the focus on the handle of a block, which is a new one once the block is in another list. */
export function useHandleFocus(element: RefObject<HTMLElement | null>, key: NodeKey) {
  useEffect(() => {
    // An outline that is hidden has one too.
    if (useDropStore.getState().focused !== key || !element.current?.checkVisibility()) return;

    if (document.activeElement === document.body) element.current.focus();
  }, [element, key]);

  // React tells of no blur where it removes the handle.
  return {
    onFocus: () => useDropStore.setState({ focused: key }),
    onBlur: () => useDropStore.setState({ focused: null }),
  };
}

type CollisionDetector = NonNullable<UseDroppableInput["collisionDetector"]>;
type Point = Parameters<CollisionDetector>[0]["dragOperation"]["position"]["current"];

// Finds where the dragged block goes while the pointer, or what the keyboard moves, is over a target.
const detector =
  (
    $find: (from: LexicalNode, point: Point, editor: LexicalEditor) => Drop | null | undefined,
  ): CollisionDetector =>
  (input) => {
    const { source, position } = input.dragOperation;
    const editor = getBodyEditor();
    const collision = pointerIntersection(input);

    if (!editor || !collision || !source) return null;

    const drop = editor.read("latest", () => {
      const node = $getNodeByKey(source.data.key);
      const from = node && $movableOf(node);

      return from ? $find(from, position.current, editor) : null;
    });

    return drop ? { ...collision, data: { drop } } : null;
  };

// Zero within the rectangle.
const distance = ({ left, right, top, bottom }: DOMRect, { x, y }: Point): number =>
  Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));

/**
 * Makes a list the target for dropping before or after the block of any row in
 * it, or into one that takes blocks. A row names its block by `data-block-row`.
 */
export function useListDrop(): (element: Element | null) => void {
  return useDroppable({
    id: useId(),
    // Above the canvas, which a drawer may cover.
    collisionPriority: 2,
    collisionDetector: detector((from, { x, y }) => {
      // The tooltip of the handle covers the rows above it.
      const [row] = document
        .elementsFromPoint(x, y)
        .flatMap((element) => element.closest<HTMLElement>("[data-block-row]") ?? []);
      const key = row?.dataset.blockRow;
      const node = key === undefined ? null : $getNodeByKey(key);

      if (!row || !node) return null;

      const { top, height } = row.getBoundingClientRect();
      const ratio = (y - top) / height;
      const side = ratio < 0.5 ? "before" : "after";
      const isMiddle = ratio > 0.25 && ratio < 0.75;
      const places: Place[] = $isContainer(node) && isMiddle ? ["inside", side] : [side];
      const place = places.find((candidate) => $canMoveTo(from, node, candidate));

      return place ? { key: node.getKey(), place, label: row.dataset.label } : null;
    }),
  }).ref;
}

/** Where the dragged block goes next to a block, or into it, while that is the target. */
export const useDropPlace = (key: NodeKey): Place | undefined =>
  useDropStore(({ drop }) => (drop?.key === key ? drop.place : undefined));

/** Makes the canvas around the editor the target for dropping at any block in it. */
export function useCanvasDrop(): (element: Element | null) => void {
  return useDroppable({
    id: useId(),
    collisionPriority: 1,
    collisionDetector: detector((from, point, editor) =>
      $dropWithin($getRoot(), from, point, editor),
    ),
  }).ref;
}

const rectOf = (editor: LexicalEditor, node: LexicalNode | null): DOMRect | undefined =>
  node ? editor.getElementByKey(node.getKey())?.getBoundingClientRect() : undefined;

// The part of a container its blocks are in, next to the header of a component.
const contentRect = (editor: LexicalEditor, node: ElementNode): DOMRect | undefined => {
  const dom = editor.getElementByKey(node.getKey());

  return (
    dom && node instanceof ComponentBlockNode ? contentOf(dom) : dom
  )?.getBoundingClientRect();
};

/**
 * Finds the place nearest to a point among the blocks in `parent`, the
 * innermost that takes the block, where a gap belongs to the nearest one. It is
 * `null` over the block itself, which stays where it is.
 */
function $dropWithin(
  parent: ElementNode,
  from: LexicalNode,
  point: Point,
  editor: LexicalEditor,
): Drop | null | undefined {
  const blocks = parent.getChildren().flatMap((node) => {
    const rect = rectOf(editor, node);

    return rect ? [{ node, rect, distance: distance(rect, point) }] : [];
  });

  if (blocks.length === 0) return undefined;

  const nearest = blocks.reduce((a, b) => (b.distance < a.distance ? b : a));

  const { node, rect } = nearest;
  const key = node.getKey();

  if (node.is(from)) return null;

  const down = (point.y - rect.top) / rect.height;

  if ($isContainer(node)) {
    const isEmpty = node.getChildren().every($isEmptyLine);
    const content = contentRect(editor, node);

    if (isEmpty ? down > 0.25 && down < 0.75 : content && distance(content, point) === 0) {
      const inner = isEmpty ? undefined : $dropWithin(node, from, point, editor);

      if (inner !== undefined) return inner;
      if ($canMoveTo(from, node, "inside")) return { key, place: "inside" };
    }
  }

  const place = down < 0.5 ? "before" : "after";

  return $canMoveTo(from, node, place) ? { key, place } : undefined;
}
