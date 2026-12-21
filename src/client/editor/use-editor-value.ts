import { useCallback, useRef, useSyncExternalStore } from "react";
import { $getNodeByKey, type LexicalEditor, type LexicalNode, type NodeKey } from "lexical";
import { sameJson } from "@/shared/json";

/**
 * What `$read` finds in an editor, read again after each of its updates. It is
 * plain data, which stays the same object while it says the same.
 */
export function useEditorValue<T>(editor: LexicalEditor, $read: () => T): T {
  const last = useRef<{ value: T }>(undefined);
  const subscribe = useCallback(
    (onChange: () => void) => editor.registerUpdateListener(onChange),
    [editor],
  );

  return useSyncExternalStore(subscribe, () => {
    const value = editor.read("latest", $read);

    if (!last.current || !sameJson(last.current.value, value)) last.current = { value };

    return last.current.value;
  });
}

/** As {@link useEditorValue} for one node, or `undefined` once it is gone. */
export const useNodeValue = <T>(
  editor: LexicalEditor,
  nodeKey: NodeKey,
  $read: (node: LexicalNode) => T,
): T | undefined =>
  useEditorValue(editor, () => {
    const node = $getNodeByKey(nodeKey);

    return node ? $read(node) : undefined;
  });
