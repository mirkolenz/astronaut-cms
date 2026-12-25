import type { ClientComponentDef, ComponentManifest } from "@/internal/user-config";

// The tests use the same component definitions for server validation and the editor.

/** A flow component with an image prop, with `overrides` for what a test changes. */
export const componentDef = (overrides: Partial<ClientComponentDef> = {}): ClientComponentDef => ({
  props: {
    type: "object",
    shape: { src: { type: "image" }, alt: { type: "string" } },
  },
  kind: "flow",
  label: "Figure",
  description: null,
  summary: null,
  icon: null,
  collections: [],
  ...overrides,
});

const figure = componentDef();

export const components: ComponentManifest = {
  Figure: figure,
  Gallery: {
    ...figure,
    props: { type: "object", shape: {} },
    children: { Tile: { ...figure, label: "Tile" } },
    label: "Gallery",
  },
  Note: { ...figure, label: "Note", children: "markdown" },
  Badge: { ...figure, label: "Badge", kind: "text" },
};
