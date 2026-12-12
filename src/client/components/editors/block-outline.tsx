/**
 * The top-level blocks of the body, to reorder by dragging and to jump to. The
 * inspector shows it while no component is selected.
 */
import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ListChecks, Puzzle, Square } from "lucide-react";
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  HISTORIC_TAG,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import { components } from "virtual:astronaut-cms/user-config";
import type { ComponentIcon } from "@/config";
import { findComponent } from "@/shared/component-lookup";
import { labelOf, summaryOf } from "@/client/lib/component-tree";
import { isJsxNode } from "@/client/lib/block-editing";
import { $isEmptyLine } from "@/client/lib/empty-lines";
import { historicUpdate } from "@/client/lib/page-history";
import { select } from "@/client/stores/inspector-store";
import { BlockList } from "@/client/components/editors/block-controls";
import { BLOCK_ICONS, HEADING_ICONS } from "@/client/components/editors/block-icons";

interface OutlineItem {
  key: string;
  icon: ComponentIcon;
  label: string;
  /** A component's summary, next to its label. */
  summary?: string;
  isComponent: boolean;
}

const $isImageParagraph = (node: LexicalNode) => {
  const children = $isElementNode(node) ? node.getChildren() : [];

  return children.length > 0 && children.every((child) => child.getType() === "image");
};

function $describe(node: LexicalNode, t: TFunction): OutlineItem {
  const key = node.getKey();

  if (isJsxNode(node)) {
    const element = node.getMdastNode();
    const def = element.name ? findComponent(element.name, components) : undefined;

    return {
      key,
      icon: def?.icon ?? Puzzle,
      label: labelOf(def, element),
      summary: summaryOf(def, element),
      isComponent: true,
    };
  }

  // A text block shows its first line, or what kind of block it is.
  const block = (icon: ComponentIcon, name: string): OutlineItem => ({
    key,
    icon,
    label: node.getTextContent().trim().split("\n")[0] || name,
    isComponent: false,
  });
  // MDXEditor's node classes are its own, so a block is known by its serialized form.
  const json: { type: string; tag?: string; listType?: string } = node.exportJSON();

  switch (json.type) {
    case "paragraph":
      // MDXEditor writes an image inside a paragraph, which holds nothing else.
      return $isImageParagraph(node)
        ? block(
            BLOCK_ICONS.image,
            t(($) => $.editors.blocks.image),
          )
        : block(
            BLOCK_ICONS.paragraph,
            t(($) => $.editors.blocks.paragraph),
          );
    case "heading": {
      const level = Number(json.tag?.slice(1) ?? 1);

      return block(
        HEADING_ICONS[level - 1] ?? Square,
        t(($) => $.editors.blocks.heading, { level }),
      );
    }
    case "list":
      return json.listType === "number"
        ? block(
            BLOCK_ICONS.numberedList,
            t(($) => $.editors.blocks.numberedList),
          )
        : block(
            json.listType === "check" ? ListChecks : BLOCK_ICONS.bulletList,
            t(($) => $.editors.blocks.bulletList),
          );
    case "quote":
      return block(
        BLOCK_ICONS.quote,
        t(($) => $.editors.blocks.quote),
      );
    case "codeblock":
      return block(
        BLOCK_ICONS.code,
        t(($) => $.editors.blocks.code),
      );
    case "table":
      return block(
        BLOCK_ICONS.table,
        t(($) => $.editors.blocks.table),
      );
    case "horizontalrule":
      return block(
        BLOCK_ICONS.divider,
        t(($) => $.editors.blocks.divider),
      );
    default:
      return block(Square, node.getType());
  }
}

function moveBlock(editor: LexicalEditor, key: string, target: string, after: boolean): void {
  historicUpdate(editor, () => {
    const node = $getNodeByKey(key);
    const anchor = $getNodeByKey(target);

    if (!node || !anchor) return;

    if (after) anchor.insertAfter(node);
    else anchor.insertBefore(node);
  });
}

/**
 * The outline of an editor's content. A block is described again only once it
 * or what it holds changed, rather than every block on every keystroke.
 */
function useOutline(editor: LexicalEditor, t: TFunction): OutlineItem[] {
  const [items, setItems] = useState<OutlineItem[]>([]);

  useLayoutEffect(() => {
    let described = new Map<string, OutlineItem>();

    const outline = (state: EditorState, changed?: (key: string) => boolean) => {
      const before = described;

      described = new Map();
      state.read(() => {
        for (const node of $getRoot().getChildren()) {
          if ($isEmptyLine(node)) continue;

          const key = node.getKey();
          const known = before.get(key);

          described.set(key, known && !changed?.(key) ? known : $describe(node, t));
        }
      });

      const next = [...described.values()];

      setItems((current) =>
        current.length === next.length && current.every((item, index) => item === next[index])
          ? current
          : next,
      );
    };

    outline(editor.getEditorState());

    return editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
      // An undo restores a whole state, which marks no block. Else a change marks
      // the blocks holding it, a component being a leaf of its own.
      if (tags.has(HISTORIC_TAG)) outline(editorState);
      else if (dirtyElements.size > 0 || dirtyLeaves.size > 0)
        outline(editorState, (key) => dirtyElements.has(key) || dirtyLeaves.has(key));
    });
  }, [editor, t]);

  return items;
}

export function BlockOutline({ editor }: { editor: LexicalEditor }) {
  const { t } = useTranslation();
  const items = useOutline(editor, t);

  const open = ({ key, isComponent }: OutlineItem) => {
    if (isComponent) {
      select({ editor, nodeKey: key, path: [], trail: [] }, { reveal: true });

      return;
    }

    editor.getElementByKey(key)?.scrollIntoView({ block: "nearest" });

    // The caret goes to the start of a text block.
    if (!editor.getEditorState().read(() => $isElementNode($getNodeByKey(key)))) return;

    editor.update(() => $getNodeByKey(key)?.selectStart());
    editor.focus();
  };

  return (
    <BlockList
      title={t(($) => $.editors.outline)}
      items={items}
      getKey={(item) => item.key}
      onMove={(from, to) => {
        const [item, target] = [items[from], items[to]];

        if (item && target) moveBlock(editor, item.key, target.key, to > from);
      }}
      row={(item) => ({
        icon: item.icon,
        label: item.label,
        summary: item.summary,
        onOpen: () => open(item),
        inspects: item.isComponent,
      })}
      empty={t(($) => $.editors.outlineEmpty)}
    />
  );
}
