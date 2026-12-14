import type { CollectionManifestEntry } from "@/shared/types";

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
