import { Accessibility } from "@dnd-kit/dom";
import { isSortable } from "@dnd-kit/react/sortable";
import i18n from "i18next";

/**
 * What a screen reader says about a drag, for the `plugins` of a `DragDropProvider`.
 * Each draggable names itself by the `label` in its `data`.
 */
export const dragAccessibility = Accessibility.configure({
  screenReaderInstructions: {
    // Read once an item shows, when the language is known.
    get draggable() {
      return i18n.t(($) => $.drag.instructions);
    },
  },
  announcements: {
    dragstart: ({ operation: { source } }) =>
      source ? i18n.t(($) => $.drag.lifted, { label: source.data.label }) : undefined,
    dragover: ({ operation: { source, target } }) =>
      source && isSortable(target) && target.id !== source.id
        ? i18n.t(($) => $.drag.moved, { label: source.data.label, position: target.index + 1 })
        : undefined,
    dragend: ({ operation: { source }, canceled }) => {
      if (!source) return undefined;

      const { label } = source.data;

      if (canceled) return i18n.t(($) => $.drag.cancelled, { label });

      return isSortable(source)
        ? i18n.t(($) => $.drag.droppedAt, { label, position: source.index + 1 })
        : i18n.t(($) => $.drag.dropped, { label });
    },
  },
} satisfies ConstructorParameters<typeof Accessibility>[1]);
