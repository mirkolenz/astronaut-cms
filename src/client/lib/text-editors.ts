/**
 * The text editor an element is in, or null outside one and in the non-editable
 * chrome of a block inside one.
 */
export function textEditorAt(element: Element): Element | null {
  const editor = element.closest("[contenteditable]");

  return editor?.matches('[contenteditable="true"]') ? editor : null;
}
