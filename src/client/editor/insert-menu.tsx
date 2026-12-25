/** The one menu to insert anything, which a "/" opens, typed or put there by the "+" of a block. */
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "i18next";
import { Image, SeparatorHorizontal, Table } from "lucide-react";
import { cn } from "cn";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  LexicalTypeaheadMenuPlugin,
  MenuOption,
  useBasicTypeaheadTriggerMatch,
  type MenuResolution,
  type MenuTextMatch,
} from "@lexical/react/LexicalTypeaheadMenuPlugin";
import { $isCodeNode } from "@lexical/code-core";
import { $createHorizontalRuleNode } from "@lexical/extension";
import {
  $createParagraphNode,
  $createTextNode,
  $findMatchingParent,
  $getNodeByKey,
  $getSelection,
  $getState,
  $isTextNode,
  $setSelection,
  $setState,
  HISTORY_MERGE_TAG,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { componentIcon } from "@/client/lib/icons";
import type { ComponentIcon } from "@/config";
import {
  $createComponent,
  $createTable,
  $createTextBlock,
  insertBlock,
} from "@/client/editor/actions";
import { INSERT_BLOCK_TYPES, TEXT_BLOCKS } from "@/client/editor/block-types";
import { Floating } from "@/client/editor/floating";
import { menuSlashState } from "@/client/editor/markdown";
import { $allowedComponents, $isWithinLine } from "@/client/editor/placement";

interface Insertable {
  key: string;
  group: string;
  label: string;
  description?: string | null;
  /** What else it is found by, the same in each language. */
  keywords?: string;
  icon: ComponentIcon;
  insert: (editor: LexicalEditor) => void;
}

class InsertOption extends MenuOption {
  readonly item: Insertable;

  constructor(item: Insertable) {
    super(item.key);
    this.item = item;
  }
}

const block = ($create: () => LexicalNode) => (editor: LexicalEditor) =>
  insertBlock(editor, $create);

// What may go to a place, of which within a line are only an image and some components.
function $insertables(at: LexicalNode, pickImage: () => void): Insertable[] {
  const media = i18n.t(($) => $.editors.media);
  const image: Insertable = {
    key: "image",
    group: media,
    label: i18n.t(($) => $.editors.blocks.image),
    keywords: "image picture photo foto",
    icon: Image,
    insert: pickImage,
  };
  const components = Object.entries($allowedComponents(at)).map(([name, def]): Insertable => ({
    key: `component/${name}`,
    group: i18n.t(($) => $.editors.components),
    label: def.label,
    description: def.description,
    icon: componentIcon(def),
    insert: block(() => $createComponent(name, def)),
  }));

  if ($isWithinLine(at)) return [image, ...components];

  return [
    ...INSERT_BLOCK_TYPES.map((type): Insertable => {
      const { label, keywords, icon } = TEXT_BLOCKS[type];

      return {
        key: type,
        group: i18n.t(($) => $.editors.text),
        label: label(),
        keywords,
        icon,
        insert: block(() => $createTextBlock(type)),
      };
    }),
    image,
    {
      key: "table",
      group: media,
      label: i18n.t(($) => $.editors.blocks.table),
      keywords: "table grid",
      icon: Table,
      insert: block($createTable),
    },
    {
      key: "divider",
      group: media,
      label: i18n.t(($) => $.editors.blocks.divider),
      keywords: "divider hr line rule linie",
      icon: SeparatorHorizontal,
      insert: block($createHorizontalRuleNode),
    },
    ...components,
  ];
}

/** Opens the menu in an empty line, the block itself or a new one after it. */
export function openInsertMenu(editor: LexicalEditor, block: NodeKey): void {
  insertBlock(
    editor,
    () => $createParagraphNode().append($setState($createTextNode("/"), menuSlashState, true)),
    block,
  );
}

// It was never part of the Markdown, so this is no edit.
export function $dropMenuSlash(key: NodeKey | undefined): void {
  const text = key === undefined ? null : $getNodeByKey(key);

  if (!$isTextNode(text) || !$getState(text, menuSlashState)) return;

  $setState(text, menuSlashState, false).splitText(1)[0]?.remove();
}

export function InsertMenu({ pickImage }: { pickImage: () => void }) {
  const { t } = useTranslation();
  const [editor] = useLexicalComposerContext();
  const [options, setOptions] = useState<InsertOption[]>([]);
  const [anchor, setAnchor] = useState<MenuResolution>();
  const line = useRef<NodeKey>(undefined);
  // A slash after a letter belongs to the text, as in "and/or".
  const matchSlash = useBasicTypeaheadTriggerMatch("/", {
    minLength: 0,
    allowWhitespace: true,
    punctuation: "",
  });

  // The menu closes once a text goes on that nothing fits.
  function $match(text: string): MenuTextMatch | null {
    const match = matchSlash(text, editor);
    const at = $getSelection()?.getNodes()[0];

    if (!match || !at || $findMatchingParent(at, $isCodeNode)) return null;

    const query = match.matchingString;

    // So does one before a space.
    if (query !== query.trimStart()) return null;

    const search = query.toLowerCase();
    const found = $insertables(at, pickImage)
      .filter(({ label, description, keywords }) =>
        `${label} ${keywords ?? ""} ${description ?? ""}`.toLowerCase().includes(search),
      )
      .map((item) => new InsertOption(item));

    setOptions(found);

    return found.length > 0 || !query.includes(" ") ? match : null;
  }

  return (
    <LexicalTypeaheadMenuPlugin
      options={options}
      onQueryChange={() => {}}
      triggerFn={$match}
      onOpen={(resolution) => {
        setAnchor(resolution);
        line.current = editor.read(() => $getSelection()?.getNodes()[0]?.getKey());
      }}
      onClose={() => editor.update(() => $dropMenuSlash(line.current), { tag: HISTORY_MERGE_TAG })}
      anchorClassName="pointer-events-none"
      onSelectOption={(option, query, close) => {
        query?.remove();
        close();
        option.item.insert(editor);
      }}
      menuRenderFn={(_, { selectedIndex, selectOptionAndCleanUp, setHighlightedIndex }) => (
        <Floating
          anchor={anchor && { getBoundingClientRect: anchor.getRect }}
          align="start"
          role="listbox"
          // The plugin closes it on Escape, and once there is no caret.
          onOpenChange={(_, { reason }) => {
            if (reason !== "escape-key") editor.update(() => $setSelection(null));
          }}
          // The caret stays in the text.
          onMouseDown={(event) => event.preventDefault()}
          className="max-h-[min(22rem,var(--available-height))] w-72 overflow-y-auto"
        >
          {options.length === 0 && (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              {t(($) => $.editors.nothingFound)}
            </p>
          )}
          {options.map((option, index) => (
            <InsertItem
              key={option.key}
              item={option.item}
              index={index}
              startsGroup={option.item.group !== options[index - 1]?.item.group}
              isSelected={index === selectedIndex}
              onHighlight={() => setHighlightedIndex(index)}
              onSelect={() => selectOptionAndCleanUp(option)}
            />
          ))}
        </Floating>
      )}
    />
  );
}

function InsertItem({
  item: { group, label, icon: Icon, description },
  index,
  startsGroup,
  isSelected,
  onHighlight,
  onSelect,
}: {
  item: Insertable;
  index: number;
  startsGroup: boolean;
  isSelected: boolean;
  onHighlight: () => void;
  onSelect: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (isSelected) element.current?.scrollIntoView({ block: "nearest" });
  }, [isSelected]);

  return (
    <>
      {startsGroup && <div className="px-3 py-2 text-xs text-muted-foreground">{group}</div>}
      <div
        ref={element}
        // What the editor names as its active descendant.
        id={`typeahead-item-${index}`}
        role="option"
        aria-selected={isSelected}
        onMouseMove={onHighlight}
        onClick={onSelect}
        className={cn(
          "flex scroll-my-1.5 items-center gap-2.5 rounded-2xl px-3 py-2 text-sm font-medium select-none",
          isSelected && "bg-accent text-accent-foreground",
        )}
      >
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0">
          <span className="block truncate">{label}</span>
          {description && (
            <span className="block truncate text-xs font-normal text-muted-foreground">
              {description}
            </span>
          )}
        </span>
      </div>
    </>
  );
}
