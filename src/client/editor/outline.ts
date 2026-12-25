/** The blocks of the body, as the inspector lists them. */
import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "i18next";
import { Code, Image, SeparatorHorizontal, Table } from "lucide-react";
import { shallow } from "zustand/shallow";
import { $isHorizontalRuleNode } from "@lexical/extension";
import { $isTableNode } from "@lexical/table";
import {
  $findMatchingParent,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isParagraphNode,
  $isRootNode,
  HISTORIC_TAG,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import type { ComponentIcon } from "@/config";
import { $textBlockType, TEXT_BLOCKS, type TextBlockType } from "@/client/editor/block-types";
import { $isEmptyLine } from "@/client/editor/blocks";
import {
  $getComponent,
  $isComponentNode,
  ComponentBlockNode,
  definitionOf,
} from "@/client/editor/nodes/component-nodes";
import { $isImageNode } from "@/client/editor/nodes/image-node";
import { $isRawNode } from "@/client/editor/nodes/raw-node";
import { $movableOf } from "@/client/editor/placement";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { labelOf, missingProps, summaryOf } from "@/client/lib/component-tree";
import { componentIcon } from "@/client/lib/icons";

export interface BlockInfo {
  key: NodeKey;
  kind: TextBlockType | "table" | "divider" | "image" | "component" | "raw";
  icon: ComponentIcon;
  /** The first line of text, or what the block is called. */
  label: string;
  /** What tells a component or an image from others. */
  summary?: string;
  /** The labels of the required props a component has no value for. */
  missing?: readonly string[];
  /** Whether it may be moved, and others next to it, which a part of a text or a list may not. */
  isMovable: boolean;
  /** The blocks in a component, and the components in any other block. */
  children: readonly BlockInfo[];
}

type Description = Pick<BlockInfo, "kind" | "icon" | "label" | "summary" | "missing">;

/** What a block is, as the outline and the inspector name it. */
export function $describeNode(node: LexicalNode): Description | undefined {
  if ($isComponentNode(node)) {
    const component = $getComponent(node);
    const def = definitionOf(component);

    return {
      kind: "component",
      icon: componentIcon(def),
      label: labelOf(def, component),
      summary: summaryOf(def, component),
      missing: missingProps(def, component),
    };
  }

  if ($isRawNode(node)) return { kind: "raw", icon: Code, label: firstLine(node.getSource()) };

  if ($isImageNode(node)) {
    const { alt } = node.getImage();

    return {
      kind: "image",
      icon: Image,
      label: i18n.t(($) => $.editors.blocks.image),
      summary: alt || undefined,
    };
  }

  const text = firstLine(node.getTextContent());

  if ($isTableNode(node))
    return { kind: "table", icon: Table, label: text || i18n.t(($) => $.editors.blocks.table) };

  if ($isHorizontalRuleNode(node))
    return {
      kind: "divider",
      icon: SeparatorHorizontal,
      label: i18n.t(($) => $.editors.blocks.divider),
    };

  const type = $textBlockType(node);

  return (
    type && { kind: type, icon: TEXT_BLOCKS[type].icon, label: text || TEXT_BLOCKS[type].label() }
  );
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** What a block is described by, where a line with nothing but an image or a component stands for that. */
export const $standIn = (node: LexicalNode): LexicalNode => {
  const only = $isParagraphNode(node) && node.getChildrenSize() === 1 ? node.getFirstChild() : null;

  return $isImageNode(only) || $isComponentNode(only) ? only : node;
};

const $holdsBlocks = (node: LexicalNode | null): boolean =>
  $isRootNode(node) || node instanceof ComponentBlockNode;

function $partsOf(node: LexicalNode): LexicalNode[] {
  if (!$isElementNode(node)) return [];

  const children = node.getChildren();

  return $holdsBlocks(node)
    ? children.filter((child) => !$isEmptyLine(child)).map($standIn)
    : children.flatMap((child) => ($isComponentNode(child) ? [child] : $partsOf(child)));
}

const reuse = <T extends object>(last: T | undefined, next: T): T =>
  last && shallow(last, next) ? last : next;

/**
 * Describes the blocks of an editor, or of a component in it, where one is described
 * again only if it `isStale`, and stays the same object while nothing it says changes.
 */
export function createOutline(): (
  isStale: (key: NodeKey) => boolean,
  root?: LexicalNode,
) => readonly BlockInfo[] {
  const known = new Map<NodeKey, BlockInfo>();

  return (isStale, root = $getRoot()) => {
    const $describe = (node: LexicalNode): BlockInfo[] => {
      const key = node.getKey();
      const last = known.get(key);

      if (last && !isStale(key)) return [last];

      const description = $describeNode(node);

      if (!description) return [];

      const children = reuse(last?.children, $partsOf(node).flatMap($describe));
      const info = reuse(last, {
        key,
        ...description,
        missing: description.missing && reuse(last?.missing, description.missing),
        isMovable: $movableOf(node) !== undefined,
        children,
      });

      known.set(key, info);

      return [info];
    };

    const blocks = $partsOf(root).flatMap($describe);

    for (const key of known.keys()) if (!$getNodeByKey(key)) known.delete(key);

    return blocks;
  };
}

/** The components around a block, from the outermost on, as the way back out to them. */
export const $ancestorsOf = (node: LexicalNode): Pick<BlockInfo, "key" | "label" | "summary">[] =>
  node
    .getParents()
    .toReversed()
    .filter($isComponentNode)
    .flatMap((parent) => {
      const description = $describeNode(parent);

      return description ? [{ key: parent.getKey(), ...description }] : [];
    });

/** The outline of an editor, or of the component `root` in it, which follows its content. */
export function useOutline(editor: LexicalEditor, root?: NodeKey): readonly BlockInfo[] {
  const { resolvedLanguage } = useTranslation().i18n;
  const [blocks, setBlocks] = useState<readonly BlockInfo[]>([]);

  useLayoutEffect(() => {
    const $outline = createOutline();
    const follow = (state: EditorState, isStale: (key: NodeKey) => boolean) => {
      const next = state.read(() => {
        const node = root === undefined ? $getRoot() : $getNodeByKey(root);

        return node ? $outline(isStale, node) : [];
      });

      setBlocks((last) => reuse(last, next));
    };

    follow(editor.getEditorState(), () => true);

    return editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
      // An undo restores a whole state, which marks no node as changed.
      if (tags.has(HISTORIC_TAG)) follow(editorState, () => true);
      else if (dirtyElements.size > 0 || dirtyLeaves.size > 0)
        follow(editorState, (key) => dirtyElements.has(key) || dirtyLeaves.has(key));
    });
    // The labels are in the language of the admin.
  }, [editor, root, resolvedLanguage]);

  return blocks;
}

/** The block of the outline the caret is in. */
export const useCurrentBlock = (editor: LexicalEditor): NodeKey | undefined =>
  useEditorValue(editor, () => {
    const node = $getSelection()?.getNodes()[0];
    const block = node && $findMatchingParent(node, (parent) => $holdsBlocks(parent.getParent()));

    return block ? $standIn(block).getKey() : undefined;
  });
