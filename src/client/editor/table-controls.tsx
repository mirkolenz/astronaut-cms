/** What changes the rows and columns of the table the caret is in. */
import { useTranslation } from "react-i18next";
import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Plus,
  Trash2,
} from "lucide-react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $deleteTableColumnAtSelection,
  $deleteTableRowAtSelection,
  $insertTableColumnAtNode,
  $insertTableColumnAtSelection,
  $insertTableRowAtNode,
  $insertTableRowAtSelection,
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  type TableCellNode,
} from "@lexical/table";
import { $findMatchingParent, $getNodeByKey, $getSelection, type NodeKey } from "lexical";
import { useAnchor } from "@/client/editor/use-anchor";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { historicUpdate } from "@/client/lib/page-history";
import { ActionsMenu } from "@/client/components/actions-menu";
import { IconButton } from "@/client/components/icon-button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/client/components/ui/dropdown-menu";

export function TableControls() {
  const [editor] = useLexicalComposerContext();
  const keys = useEditorValue(editor, () => {
    const at = $getSelection()?.getNodes()[0];
    const cell = at && $findMatchingParent(at, $isTableCellNode);
    const table = cell && $findMatchingParent(cell, $isTableNode);

    return table ? { cell: cell.getKey(), table: table.getKey() } : undefined;
  });

  return keys && <Controls {...keys} />;
}

function Controls({ cell, table }: { cell: NodeKey; table: NodeKey }) {
  const { t } = useTranslation();
  const [editor] = useLexicalComposerContext();
  const cellAnchor = useAnchor(editor, cell);
  const tableAnchor = useAnchor(editor, table);
  const update = ($change: () => void) => () =>
    historicUpdate(editor, $change, { takesFocus: true });

  // Adds after the last cell, which is in the last row and column.
  const append = ($insert: (cell: TableCellNode, insertAfter: boolean) => void) =>
    update(() => {
      const node = $getNodeByKey(table);
      const row = $isTableNode(node) ? node.getLastChild() : null;
      const last = $isTableRowNode(row) ? row.getLastChild() : null;

      if ($isTableCellNode(last)) $insert(last, true);
    });

  const edge = "absolute bg-muted/50 text-muted-foreground rounded-lg";

  return (
    <>
      <IconButton
        label={t(($) => $.editors.addColumn)}
        style={tableAnchor}
        className={`${edge} inset-y-[anchor(inside)] left-[calc(anchor(right)+4px)] h-auto w-4`}
        onClick={append($insertTableColumnAtNode)}
      >
        <Plus />
      </IconButton>
      <IconButton
        label={t(($) => $.editors.addRow)}
        style={tableAnchor}
        className={`${edge} inset-x-[anchor(inside)] top-[calc(anchor(bottom)+4px)] h-4 w-auto`}
        onClick={append($insertTableRowAtNode)}
      >
        <Plus />
      </IconButton>
      <ActionsMenu
        label={t(($) => $.editors.cellActions)}
        size="icon-xs"
        style={cellAnchor}
        // Back to the caret in the cell.
        finalFocus={() => editor.getRootElement()}
        className="absolute top-[calc(anchor(top)-0.75rem)] right-[calc(anchor(right)+0.25rem)]"
      >
        <DropdownMenuItem onClick={update(() => $insertTableRowAtSelection(false))}>
          <ArrowUpToLine />
          {t(($) => $.editors.rowAbove)}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={update(() => $insertTableRowAtSelection(true))}>
          <ArrowDownToLine />
          {t(($) => $.editors.rowBelow)}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={update(() => $insertTableColumnAtSelection(false))}>
          <ArrowLeftToLine />
          {t(($) => $.editors.columnBefore)}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={update(() => $insertTableColumnAtSelection(true))}>
          <ArrowRightToLine />
          {t(($) => $.editors.columnAfter)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={update(() => $deleteTableRowAtSelection())}
        >
          <Trash2 />
          {t(($) => $.editors.deleteRow)}
        </DropdownMenuItem>
        <DropdownMenuItem
          variant="destructive"
          onClick={update(() => $deleteTableColumnAtSelection())}
        >
          <Trash2 />
          {t(($) => $.editors.deleteColumn)}
        </DropdownMenuItem>
      </ActionsMenu>
    </>
  );
}
