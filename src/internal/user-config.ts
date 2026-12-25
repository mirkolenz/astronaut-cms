import type { CollectionOptions, ComponentDefinition, IconName, SidebarEntry } from "@/config";
import type { DescribedComponent } from "@/shared/field-schema";
import type { ContentI18n } from "@/shared/i18n";
import { zodToFieldSchema } from "@/shared/zod-to-field";
import { componentSchema } from "@/shared/component-props";
import { componentIndex } from "@/shared/component-lookup";

export interface ClientComponentDef extends DescribedComponent {
  icon: IconName | null;
}

export type ComponentManifest = Record<string, ClientComponentDef>;

/** The exports of `cms.config.ts`, each optional. */
export interface CmsConfigModule {
  components?: Record<string, ComponentDefinition>;
  collections?: Record<string, CollectionOptions>;
  sidebar?: Record<string, SidebarEntry>;
}

/**
 * Lowers the components after {@link componentIndex} has checked their names.
 * `i18n` lays out the `localized()` props, see {@link zodToFieldSchema}.
 */
export function processUserConfig(
  components: Record<string, ComponentDefinition> = {},
  i18n: ContentI18n | null,
): ComponentManifest {
  componentIndex(components);

  const lower = (defs: Record<string, ComponentDefinition>): ComponentManifest =>
    Object.fromEntries(
      Object.entries(defs).map(([name, def]) => [
        name,
        {
          props: zodToFieldSchema(componentSchema(def), i18n),
          children: typeof def.children === "object" ? lower(def.children) : def.children,
          kind: def.kind ?? "flow",
          label: def.label ?? name,
          description: def.description ?? null,
          summary: def.summary ?? null,
          icon: def.icon ?? null,
          collections: def.collections ?? [],
        },
      ]),
    );

  return lower(components);
}

/** The key of a page names its component in the public UI module. */
export type SidebarItem = { key: string; label: string; icon?: IconName } & (
  | { kind: "page" }
  | { kind: "link"; href: string }
);
