import type { EditorThemeClasses } from "lexical";

// Lexical takes a click on the marker, which has to be within the item, as one on a checkbox.
const CHECKBOX =
  "relative -ms-6 list-none ps-6 before:absolute before:start-0 before:top-1.5 before:size-4 before:cursor-pointer before:rounded before:border before:border-input";

/** The classes of what "prose" leaves open, since it styles the text itself. */
export const theme: EditorThemeClasses = {
  text: { strikethrough: "line-through" },
  list: {
    nested: { listitem: "list-none before:hidden" },
    listitemUnchecked: CHECKBOX,
    listitemChecked: `${CHECKBOX} text-muted-foreground line-through before:grid before:place-content-center before:border-primary before:bg-primary before:text-xs/none before:text-primary-foreground before:content-['✓']`,
  },
  code: "block overflow-x-auto rounded-lg border p-4 whitespace-pre",
  tableScrollableWrapper: "my-5 overflow-x-auto",
  tableCellSelected: "bg-brand/15!",
  hrSelected: "ring-2 ring-ring",
};
