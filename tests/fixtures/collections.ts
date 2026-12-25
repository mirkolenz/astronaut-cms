import type { CollectionManifest, CollectionManifestEntry } from "@/shared/types";

export const siteManifest = (collections: CollectionManifest = {}) => ({
  collections,
  components: {},
  sidebar: [],
});

/** A glob collection of `posts`, with `overrides` for whatever else a test cares about. */
export const globCollection = (
  pattern: string | string[],
  base: string,
  overrides: Partial<CollectionManifestEntry> = {},
): CollectionManifestEntry => ({
  name: "posts",
  type: "content",
  schema: null,
  loaderType: "glob",
  loaderPattern: pattern,
  loaderBase: base,
  loaderFileName: null,
  sort: { by: "id" },
  i18n: null,
  fixedEntries: null,
  ...overrides,
});

export const blogCollection: CollectionManifestEntry = {
  name: "posts",
  type: "content",
  loaderType: "glob",
  loaderPattern: "**/*.md",
  loaderBase: "src/content/blog",
  loaderFileName: null,
  sort: { by: "id" },
  i18n: null,
  fixedEntries: null,
  schema: { type: "object", shape: { title: { type: "string" } } },
};

export const authorsCollection: CollectionManifestEntry = {
  name: "authors",
  type: "data",
  loaderType: "file",
  loaderPattern: null,
  loaderBase: null,
  loaderFileName: "src/data/authors.json",
  sort: { by: "file" },
  i18n: null,
  fixedEntries: null,
  schema: { type: "object", shape: { name: { type: "string" } } },
};
