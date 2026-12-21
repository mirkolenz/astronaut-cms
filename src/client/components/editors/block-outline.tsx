/** The blocks of the body and those in them, to jump to and to move by dragging. */
import { memo, useDeferredValue, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { $getNodeByKey, type LexicalEditor, type NodeKey } from "lexical";
import { GripVertical } from "lucide-react";
import { cn } from "cn";
import { TEXT_BLOCKS } from "@/client/editor/block-types";
import { useBlockDrag, useDropPlace, useHandleFocus, useListDrop } from "@/client/editor/drag";
import { useCurrentBlock, useOutline, type BlockInfo } from "@/client/editor/outline";
import { select } from "@/client/stores/inspector-store";
import { CollapsiblePanel } from "@/client/components/collapsible-panel";
import { DisclosureChevron } from "@/client/components/disclosure-chevron";
import { EmptyHint, MissingProps } from "@/client/components/editors/block-controls";
import { IconButton } from "@/client/components/icon-button";
import { Button } from "@/client/components/ui/button";
import { Collapsible, CollapsibleTrigger } from "@/client/components/ui/collapsible";

// Text takes the caret, and any other block opens in the inspector.
function show(editor: LexicalEditor, { key, kind }: BlockInfo): void {
  if (!(kind in TEXT_BLOCKS) && kind !== "table") {
    select({ block: key }, { reveal: true });

    return;
  }

  editor.update(() => $getNodeByKey(key)?.selectStart());
  // Last, since taking the focus scrolls to the caret too.
  editor.focus(() =>
    editor.getElementByKey(key)?.scrollIntoView({ block: "center", behavior: "smooth" }),
  );
}

/** The blocks of an editor, or of the component `root` in it, as a tree that says `empty` without any. */
export function BlockTree({
  editor,
  root,
  empty,
}: {
  editor: LexicalEditor;
  root?: NodeKey;
  empty: string;
}) {
  const blocks = useOutline(editor, root);
  // The rows follow once there is time, so a long list holds up nothing.
  const shown = useDeferredValue(blocks, []);
  const current = useDeferredValue(useCurrentBlock(editor));
  const dropRef = useListDrop();

  return blocks.length > 0 ? (
    // The handles are in the padding of the panel.
    <div ref={dropRef} className="-ml-5">
      <BlockRows editor={editor} blocks={shown} current={current} depth={0} />
    </div>
  ) : (
    <EmptyHint>{empty}</EmptyHint>
  );
}

interface RowProps {
  editor: LexicalEditor;
  /** The block the caret is in. */
  current: NodeKey | undefined;
  /** How many blocks it is in. */
  depth: number;
}

const holds = ({ key, children }: BlockInfo, block: NodeKey): boolean =>
  key === block || children.some((child) => holds(child, block));

const BlockRows = memo(function BlockRows({
  blocks,
  current,
  ...props
}: RowProps & { blocks: readonly BlockInfo[] }) {
  return (
    <ul>
      {blocks.map((block) => (
        <BlockRow
          key={block.key}
          block={block}
          current={current && holds(block, current) ? current : undefined}
          {...props}
        />
      ))}
    </ul>
  );
});

// Typing and moving the caret change few blocks, so the rows of all the others stay as they are.
const BlockRow = memo(function BlockRow({
  block,
  editor,
  current,
  depth,
}: RowProps & { block: BlockInfo }) {
  const { t } = useTranslation();
  const { key, icon: Icon, label, summary, missing = [], isMovable, children } = block;
  const name = summary ? `${label} ${summary}` : label;
  const isCurrent = key === current;
  // A row is as wide as any other, so that dragging straight up or down reaches every level.
  const indent = depth * 16;
  const row = useRef<HTMLDivElement>(null);
  const place = useDropPlace(key);

  useEffect(() => {
    if (isCurrent) row.current?.scrollIntoView({ block: "nearest" });
  }, [isCurrent]);

  const content = (
    <>
      <div
        data-block-row={key}
        data-label={name}
        style={{ paddingLeft: indent }}
        className="group/row flex items-center"
      >
        {isMovable ? (
          <DragHandle block={{ key, icon: Icon, label: name }} />
        ) : (
          <span className="w-5 shrink-0" />
        )}
        <div
          ref={row}
          className={cn(
            "flex min-w-0 flex-1 scroll-my-5 items-center gap-1 rounded-xl pr-2 group-hover/row:bg-muted",
            isCurrent && "bg-accent",
            place === "inside" && "bg-brand/10 ring-2 ring-brand ring-inset",
          )}
        >
          {children.length > 0 ? (
            <CollapsibleTrigger
              render={<Button variant="ghost" size="icon-xs" />}
              aria-label={t(($) => $.editors.contentsOf, { label: name })}
              className="group/disclosure text-muted-foreground aria-expanded:not-hover:bg-transparent"
            >
              <DisclosureChevron />
            </CollapsibleTrigger>
          ) : (
            <span className="size-6 shrink-0" />
          )}
          <button
            type="button"
            aria-current={isCurrent}
            onClick={() => show(editor, block)}
            className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-xl px-1.5 text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">
              {label}
              {summary && <span className="text-muted-foreground"> {summary}</span>}
            </span>
          </button>
          <MissingProps labels={missing} />
        </div>
      </div>
      {children.length > 0 && (
        <CollapsiblePanel>
          <BlockRows editor={editor} blocks={children} current={current} depth={depth + 1} />
        </CollapsiblePanel>
      )}
      {/* After a block is after all that is in it. */}
      {(place === "before" || place === "after") && (
        <div
          style={{ left: indent }}
          className={cn(
            "pointer-events-none absolute right-0 ml-5 h-0.5 rounded-full bg-brand",
            place === "before" ? "top-0" : "bottom-0",
          )}
        />
      )}
    </>
  );

  return children.length > 0 ? (
    <Collapsible defaultOpen render={<li />} className="relative">
      {content}
    </Collapsible>
  ) : (
    <li className="relative">{content}</li>
  );
});

type DragBlock = Parameters<typeof useBlockDrag>[1];

function DragHandle({ block }: { block: DragBlock }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLButtonElement>(null);
  // dnd-kit goes through all it knows with each one added, so it learns of a handle once it is used.
  const [isUsed, setUsed] = useState(false);

  const { onFocus, onBlur } = useHandleFocus(ref, block.key);

  return (
    <>
      <IconButton
        ref={ref}
        label={t(($) => $.editors.reorder, { label: block.label })}
        tooltip={t(($) => $.editors.dragToReorder)}
        aria-roledescription={t(($) => $.drag.handle)}
        // Right away, as a touch comes with the press that drags.
        onPointerEnter={() => flushSync(() => setUsed(true))}
        onFocus={() => {
          setUsed(true);
          onFocus();
        }}
        onBlur={onBlur}
        className="w-5 cursor-grab text-muted-foreground"
      >
        <GripVertical />
      </IconButton>
      {isUsed && <Draggable handle={ref} block={block} />}
    </>
  );
}

function Draggable({
  handle,
  block,
}: {
  handle: RefObject<HTMLButtonElement | null>;
  block: DragBlock;
}) {
  useBlockDrag(handle, block);

  return null;
}
