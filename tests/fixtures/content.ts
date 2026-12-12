import { type ReferenceSchema, referenceSchema } from "@/shared/entry-references";
import type { FieldSchema } from "@/shared/field-schema";
import type { ContentI18n } from "@/shared/i18n";
import type { CollectionSort } from "@/shared/types";

// Stand-in for the build-time `virtual:astronaut-cms/content` module.
export const sorts: Record<string, CollectionSort> = {
  events: { by: "file" },
  pages: { by: "natural" },
  wines: { by: "field", field: "number" },
};
export const fileOrder: Record<string, string[]> = { events: ["b", "c", "a"] };

const referencing = (field: string): FieldSchema => ({
  type: "object",
  shape: { title: { type: "string" }, [field]: { type: "reference", collection: "team" } },
});

// Pruned the way the integration prunes the collection schemas.
export const references: Record<string, ReferenceSchema> = Object.fromEntries(
  Object.entries({ posts: referencing("author"), team: referencing("mentor") }).flatMap(
    ([name, schema]) => {
      const pruned = referenceSchema(schema);

      return pruned ? [[name, pruned]] : [];
    },
  ),
);
export const contentI18n: ContentI18n | null = { locales: ["de", "en"], defaultLocale: "de" };
