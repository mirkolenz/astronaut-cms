import { useLayoutEffect, type CSSProperties } from "react";
import type { LexicalEditor, NodeKey } from "lexical";

/**
 * The style that places an element next to a node by CSS anchor positioning. It
 * has to come after the editor, in the same positioned parent.
 */
export function useAnchor(editor: LexicalEditor, key: NodeKey | undefined): CSSProperties {
  const name = `--node-${key}`;

  useLayoutEffect(() => {
    if (key === undefined) return undefined;

    // Lexical may render the node anew, and leaves styles it does not know alone.
    const follow = () => editor.getElementByKey(key)?.style.setProperty("anchor-name", name);

    follow();

    return editor.registerUpdateListener(follow);
  }, [editor, key, name]);

  return { positionAnchor: name };
}
