/**
 * Browser-side normalization of the user's `cms.config.ts`. Runs inside the
 * admin bundle (it must, since component `icon`/`editor` are live React refs)
 * and lowers each component's Zod `props` into a serializable `FieldSchema`
 * via {@link zodToFieldSchema}, so the form renderer never sees a live Zod
 * instance. This module is intentionally free of any `astro:*` / `astro/*`
 * import, so nothing Node-only leaks into the client.
 */
import type {
  CollectionOptions,
  ComponentDefinition,
  ComponentIcon,
  HooksOptions,
  JsxEditor,
  SidebarEntry,
  PageModule,
} from "@/config";
import type { DescribedComponent } from "@/shared/field-schema";
import type { ContentI18n } from "@/shared/i18n";
import { zodToFieldSchema } from "@/shared/zod-to-field";
import { componentSchema } from "@/shared/component-props";
import { componentIndex } from "@/shared/component-lookup";

export interface ClientComponentDef extends DescribedComponent {
  icon: ComponentIcon | null;
  editor: JsxEditor | null;
}

export type ComponentManifest = Record<string, ClientComponentDef>;

/** The exports of `cms.config.ts`, each optional. */
export interface CmsConfigModule {
  components?: Record<string, ComponentDefinition>;
  collections?: Record<string, CollectionOptions>;
  sidebar?: Record<string, SidebarEntry>;
  hooks?: HooksOptions;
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
          editor: def.editor ?? null,
          collections: def.collections ?? [],
        },
      ]),
    );

  return lower(components);
}

/** An entry of the `sidebar` export, a page of the admin or a link out of it. */
export type SidebarItem = { key: string; label: string; icon: ComponentIcon | null } & (
  | { kind: "page"; load: PageModule }
  | { kind: "link"; href: string }
);

/** The admin's view of `cms.config.ts`, as `virtual:astronaut-cms/user-config` exports it. */
export interface UserModule {
  components: ComponentManifest;
  collectionIcons: Record<string, ComponentIcon>;
  sidebar: SidebarItem[];
  hooks: HooksOptions;
}

/**
 * Lowers `cms.config.ts` into its {@link UserModule}.
 * The module is passed whole, so the bundler does not warn about the exports a site leaves out.
 * The collections contribute their icons only, the one option the manifest
 * cannot carry, being live components. `pages` imports the `component` of each
 * page of `sidebar`, which only generated code can name.
 */
export function processUserModule(
  { components, collections = {}, sidebar = {}, hooks = {} }: CmsConfigModule,
  i18n: ContentI18n | null,
  pages: Record<string, PageModule>,
): UserModule {
  return {
    components: processUserConfig(components, i18n),
    collectionIcons: Object.fromEntries(
      Object.entries(collections).flatMap(([name, { icon }]) => (icon ? [[name, icon]] : [])),
    ),
    sidebar: Object.entries(sidebar).map(([key, options]): SidebarItem => {
      const item = { key, label: options.label, icon: options.icon ?? null };

      if ("href" in options) return { ...item, kind: "link", href: options.href };

      const load = pages[key];

      if (!load) throw new Error(`cms.config sidebar: the page "${key}" has no module.`);

      return { ...item, kind: "page", load };
    }),
    hooks,
  };
}
