import { startTransition, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SortableDraggable, SortableDroppable } from "@dnd-kit/dom/sortable";
import { DragDropProvider } from "@dnd-kit/react";
import { isSortable, useSortable, type UseSortableInput } from "@dnd-kit/react/sortable";
import { useTranslation } from "react-i18next";
import { GripVertical } from "lucide-react";
import { cn } from "cn";
import { IconButton } from "@/client/components/icon-button";
import { arrayMove } from "@/client/lib/arrays";
import { dragAccessibility } from "@/client/lib/drag-accessibility";

interface SortableListProps<T> {
  items: readonly T[];
  getKey: (item: T, index: number) => string;
  /** What an item is called, by its handle and to a screen reader. */
  label: (item: T, index: number) => string;
  /**
   * Left out for a list in a fixed order, whose items have no handle.
   * A move that is saved first returns a promise, and shows until that settles.
   */
  onMove?: (from: number, to: number) => void | Promise<void>;
  /** Keeps the handles in place but inactive, such as while a move is saved. */
  disabled?: boolean;
  /** Renders an item at its index in `items`, with its drag `handle` placed wherever it belongs. */
  children: (item: T, index: number, handle: ReactNode) => ReactNode;
  className?: string;
}

/**
 * Finds the farthest item whose middle the dragged one's edge has passed. By the
 * pointer, as by default, a tall item would swap back and forth with a short one.
 */
const passedMiddle: NonNullable<UseSortableInput["collisionDetector"]> = ({
  droppable,
  dragOperation: { source, shape },
}) => {
  if (!(source instanceof SortableDraggable && droppable instanceof SortableDroppable)) return null;
  if (!droppable.shape || !shape) return null;

  const { top, bottom } = shape.current.boundingRectangle;
  const middle = droppable.shape.center.y;
  const offset = droppable.index - source.index;

  if ((offset > 0 && bottom <= middle) || (offset < 0 && top >= middle)) return null;

  return { id: droppable.id, value: Math.abs(offset), type: 0, priority: 0 };
};

/**
 * A list reordered by its items' handles, by dragging or with the keyboard.
 * Each list is a drag context of its own, so lists nest without affecting each other.
 */
export function SortableList<T>({
  items,
  getKey,
  label,
  onMove,
  disabled = false,
  children,
  className,
}: SortableListProps<T>) {
  // The place of each key in the dropped order, until the parent has taken the move or failed to.
  const [order, setOrder] = useState<ReadonlyMap<string, number>>();
  const rows = items.map((item, index) => ({ key: getKey(item, index), item, index }));

  if (!onMove) {
    return (
      <ul className={className}>
        {rows.map(({ key, item, index }) => (
          <li key={key}>{children(item, index, null)}</li>
        ))}
      </ul>
    );
  }

  const move = async (from: number, to: number) => {
    const keys = rows.map(({ key }) => key);

    // dnd-kit has moved the elements by itself. React has to know that order
    // before it can render another one, such as the old one after a failure.
    flushSync(() => setOrder(new Map(arrayMove(keys, from, to).map((key, index) => [key, index]))));

    try {
      await onMove(from, to);
    } finally {
      startTransition(() => setOrder(undefined));
    }
  };

  const shown = order
    ? rows.toSorted((a, b) => (order.get(a.key) ?? -1) - (order.get(b.key) ?? -1))
    : rows;

  return (
    <DragDropProvider
      plugins={(defaults) => [...defaults, dragAccessibility]}
      onDragEnd={({ canceled, operation: { source } }) => {
        if (canceled || !isSortable(source) || source.index === source.initialIndex) return;

        void move(source.initialIndex, source.index);
      }}
    >
      <ul className={className}>
        {shown.map(({ key, item, index }, position) => (
          <SortableItem
            key={key}
            id={key}
            index={position}
            label={label(item, index)}
            disabled={disabled}
          >
            {(handle) => children(item, index, handle)}
          </SortableItem>
        ))}
      </ul>
    </DragDropProvider>
  );
}

function SortableItem({
  id,
  index,
  label,
  disabled,
  children,
}: {
  id: string;
  index: number;
  label: string;
  disabled: boolean;
  children: (handle: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { ref, handleRef, isDragSource } = useSortable({
    id,
    index,
    disabled,
    data: { label },
    collisionDetector: passedMiddle,
  });

  return (
    <li
      ref={ref}
      // Important, since dnd-kit resets the background of a dragged element.
      className={cn(
        "rounded-2xl transition-shadow",
        isDragSource && "bg-popover! shadow-lg ring-1 ring-foreground/5",
      )}
    >
      {children(
        <IconButton
          ref={handleRef}
          label={t(($) => $.editors.reorder, { label })}
          tooltip={t(($) => $.editors.dragToReorder)}
          aria-roledescription={t(($) => $.drag.handle)}
          aria-disabled={disabled}
          className={cn("shrink-0 text-muted-foreground", disabled ? "opacity-50" : "cursor-grab")}
        >
          <GripVertical />
        </IconButton>,
      )}
    </li>
  );
}
