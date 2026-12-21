import type { ClientComponentDef, ComponentManifest } from "@/internal/user-config";
import type { ComponentIcon, HooksOptions } from "@/config";

// Stand-in for the build-time `virtual:astronaut-cms/user-config` module, which
// the admin bundle types as the full `ComponentManifest`. A component with an
// asset prop, one that takes it as a child, one with Markdown content and one
// within a line are enough to exercise MDX bodies. Anything that only walks prop
// schemas takes the structural `ComponentSchemaMap`, which this satisfies.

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

export const collectionIcons: Record<string, ComponentIcon> = {};

export const hooks: HooksOptions = {};
