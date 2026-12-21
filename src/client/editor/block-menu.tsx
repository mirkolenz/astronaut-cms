import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, RefreshCw } from "lucide-react";
import type { LexicalEditor, NodeKey } from "lexical";
import { $turnableTypes, turnInto, useBlockActions } from "@/client/editor/actions";
import { $textBlockType, TEXT_BLOCKS, type TextBlockType } from "@/client/editor/block-types";
import { useNodeValue } from "@/client/editor/use-editor-value";
import { ActionItems } from "@/client/components/editors/block-controls";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/client/components/ui/dropdown-menu";

/** The types a text can have, with the one it is of checked. */
export function TextTypeItems({
  types,
  current,
  onSelect,
}: {
  types: readonly TextBlockType[];
  current: TextBlockType | undefined;
  onSelect: (type: TextBlockType) => void;
}) {
  return (
    <DropdownMenuRadioGroup value={current} onValueChange={onSelect}>
      {types.map((type) => {
        const { icon: Icon, label } = TEXT_BLOCKS[type];

        return (
          <DropdownMenuRadioItem key={type} value={type} closeOnClick>
            <Icon />
            {label()}
          </DropdownMenuRadioItem>
        );
      })}
    </DropdownMenuRadioGroup>
  );
}

/** What can be done to a block, as the items of a menu. */
export function BlockMenuItems({
  editor,
  blockKey,
  isTurned,
}: {
  editor: LexicalEditor;
  blockKey: NodeKey;
  /** Whether a text got a new type, and so has the focus once the menu is closed. */
  isTurned?: RefObject<boolean>;
}) {
  const { t } = useTranslation();
  const actions = useBlockActions(editor, blockKey);
  const { move } = actions;
  const text = useNodeValue(editor, blockKey, (node) => ({
    type: $textBlockType(node),
    types: $turnableTypes(node),
  }));

  return (
    <>
      {text?.type && (
        <>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2.5">
              <RefreshCw />
              {t(($) => $.editors.turnInto)}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent finalFocus={() => !isTurned?.current}>
              <TextTypeItems
                types={text.types}
                current={text.type}
                onSelect={(type) => {
                  turnInto(editor, type, blockKey);

                  if (isTurned) isTurned.current = true;
                }}
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuItem disabled={!move[-1]} onClick={move[-1]}>
        <ArrowUp />
        {t(($) => $.editors.moveUp)}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!move[1]} onClick={move[1]}>
        <ArrowDown />
        {t(($) => $.editors.moveDown)}
      </DropdownMenuItem>
      <ActionItems actions={actions} />
    </>
  );
}
