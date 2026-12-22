/**
 * A reference in the editor's words: its collection, entry, and the labels that lead to
 * the value, such as "Gallery, Images, Item 3".
 */
import i18n from "i18next";
import { components } from "virtual:astronaut-cms/user-config";
import config from "@/client/lib/config";
import { collectionLabel } from "@/client/lib/collections";
import { pathLabels, propLabels } from "@/client/lib/field-values";
import { componentLookup } from "@/shared/component-lookup";
import { formatPath, propPath } from "@/shared/diagnostics";
import { MARKDOWN_IMAGE } from "@/shared/entry-assets";
import { objectShape } from "@/shared/field-schema";
import type { Reference } from "@/shared/references";

function placeLabels({ collection, where, declared }: Reference): string[] {
  const [first, ...rest] = where;

  if (!declared) return [i18n.t(($) => $.references.text)];

  if (first === MARKDOWN_IMAGE) return [i18n.t(($) => $.references.image)];

  // The prop of a component in the body, see `propPath`.
  for (const [name, def] of componentLookup(components)) {
    const prop = Object.entries(objectShape(def.props) ?? {}).find(
      ([key]) => propPath(name, key) === first,
    );

    if (prop) return propLabels(def.label, ...prop, rest);
  }

  const schema = config.collections[collection]?.schema;

  return (schema && pathLabels(schema, where)) ?? [formatPath(where)];
}

export function referenceLabel(reference: Reference): string {
  const { collection, entryId, draft } = reference;
  const label = `${collectionLabel(collection)} / ${entryId} (${placeLabels(reference).join(", ")})`;

  return draft ? i18n.t(($) => $.references.inDraft, { label, draft }) : label;
}
