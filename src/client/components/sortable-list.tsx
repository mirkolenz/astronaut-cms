import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { GripVertical } from "lucide-react";
import { cn } from "cn";
import { IconButton } from "@/client/components/icon-button";

interface SortableListProps<T> {
  items: readonly T[];
  getKey: (item: T, index: number) => string;
  /** What an item is called, which its handle is named after. */
  label?: (item: T, index: number) => string;
  /** Left out for a list in a fixed order, whose items have no handle. */
  onMove?: (from: number, to: number) => void;
  /** Keeps the handles in place but inactive, such as while a move is saved. */
  disabled?: boolean;
  /** Renders an item, with its drag `handle` placed wherever it belongs. */
  children: (item: T, index: number, handle: ReactNode) => ReactNode;
  className?: string;
}

/**
 * A list reordered by dragging an item's handle, with a mouse, a pen or a finger
 * alike, or with the arrow keys while it has focus.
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
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const moved = useRef<{ key: string; to: number } | null>(null);

  // The index of the row of this list under a point, a row of a list nested in it included.
  const rowAt = (x: number, y: number): number => {
    const target = document.elementFromPoint(x, y);

    return [...(listRef.current?.children ?? [])].findIndex((row) => row.contains(target));
  };

  // A moved item's handle can lose focus when its element is reinserted,
  // so it is focused again once the move shows, which a saved move delays.
  useLayoutEffect(() => {
    const pending = moved.current;

    if (!pending || items.findIndex((item, i) => getKey(item, i) === pending.key) !== pending.to)
      return;

    moved.current = null;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-sortable-key="${CSS.escape(pending.key)}"]`)
      ?.focus();
  });

  return (
    <ul ref={listRef} className={className}>
      {items.map((item, index) => {
        const key = getKey(item, index);
        const name = label?.(item, index);
        const handle = onMove && (
          <IconButton
            label={
              name ? t(($) => $.editors.reorderNamed, { label: name }) : t(($) => $.editors.reorder)
            }
            aria-disabled={disabled}
            data-sortable-key={key}
            className={cn(
              "shrink-0 touch-none text-muted-foreground",
              disabled ? "opacity-50" : "cursor-grab active:cursor-grabbing",
            )}
            // Captured, so the drag follows the pointer anywhere until it is let go.
            onPointerDown={(event) => {
              if (disabled || !event.isPrimary || event.button !== 0) return;

              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag({ from: index, over: index });
            }}
            onPointerMove={(event) => {
              if (!drag) return;

              const over = rowAt(event.clientX, event.clientY);

              if (over >= 0 && over !== drag.over) setDrag({ ...drag, over });
            }}
            onPointerUp={() => {
              if (drag && drag.over !== drag.from) {
                onMove(drag.from, drag.over);
                moved.current = { key, to: drag.over };
              }

              setDrag(null);
            }}
            onPointerCancel={() => setDrag(null)}
            onKeyDown={(event) => {
              const to =
                event.key === "ArrowUp"
                  ? index - 1
                  : event.key === "ArrowDown"
                    ? index + 1
                    : undefined;

              if (disabled || to === undefined || to < 0 || to >= items.length) return;

              event.preventDefault();
              onMove(index, to);
              moved.current = { key, to };
            }}
          >
            <GripVertical />
          </IconButton>
        );

        return (
          <li
            key={key}
            className={cn(
              "rounded-md",
              drag?.from === index && "opacity-50",
              drag && drag.over === index && drag.from !== index && "ring-2 ring-ring",
            )}
          >
            {children(item, index, handle)}
          </li>
        );
      })}
    </ul>
  );
}
