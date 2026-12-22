import i18n from "i18next";
import { expect, it } from "vitest";
import en from "@/client/i18n/locales/en";
import { setConfig } from "@/client/lib/config";
import type { CmsClientConfig } from "@/integration/types";
import type { FieldSchema } from "@/shared/field-schema";
import { referenceLabel } from "@/client/lib/reference-label";
import { blogCollection } from "@tests/fixtures/collections";

it("words a reference by the labels that lead to its value", async () => {
  await i18n.init({ resources: { en: { translation: en } }, lng: "en" });
  const schema: FieldSchema = {
    type: "object",
    shape: {
      shots: {
        type: "array",
        element: { type: "object", shape: { src: { type: "image", label: "Photo" } } },
      },
    },
  };
  // Only the collections are read.
  setConfig({
    collections: { posts: { ...blogCollection, schema } },
  } as unknown as CmsClientConfig);
  const at = (where: (string | number)[]) =>
    referenceLabel({ collection: "posts", entryId: "hello", where, declared: true });

  expect(at(['<Figure> prop "src"'])).toBe("Posts / hello (Figure, Src)");
  expect(at(["shots", 2, "src"])).toBe("Posts / hello (Shots, Item 3, Photo)");
});
