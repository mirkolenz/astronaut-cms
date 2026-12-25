import type { ComponentType, ReactNode } from "react";
import type { z } from "astro/zod";
import type { schemaHelpers } from "@/shared/cms-markers";
import type { CollectionSort, IconName } from "@/shared/types";
import type { MediaLibraryId, MediaLocation } from "@/shared/media";

export { DEFAULT_MOUNT_POINT } from "@/shared/auth";

/** A rendered icon in the admin. */
export type ComponentIcon = (props: { className?: string }) => ReactNode;

export type { IconRegistry } from "@/shared/types";

/** The public client's icons, taking precedence over Lucide in the site config. */
/* @__NO_SIDE_EFFECTS__ */
export function defineIcons<T extends Record<string, ComponentIcon>>(icons: T): T {
  return icons;
}

/**
 * `file()` names an asset in either media library that is bundled as the file
 * itself. `imagePath()` keeps a repository image as a path until a page
 * resolves it, so reading the field on the server does not import the image.
 * Use Astro's `image()` for imported metadata or `libraryImage(image)` to
 * accept object-store URLs too.
 */
export {
  anchorMarker as anchor,
  fileMarker as file,
  imagePathMarker as imagePath,
  libraryImage,
  linkMarker as link,
  localizedMarker as localized,
  richTextMarker as richText,
} from "@/shared/cms-markers";

/**
 * Filled in for each site by the types the integration generates, with the
 * collection names of its content config. Empty where those types are not loaded.
 */
export interface CollectionRegistry {}

/** A collection of the content config, or any string before `astro sync` names them. */
export type CollectionName = CollectionRegistry extends { name: infer N extends string }
  ? N
  : string;

type Helpers = ReturnType<typeof schemaHelpers>;

/**
 * The asset, link, anchor, rich text and reference helpers
 * a component's props function receives. An `image()` prop is written as a path
 * and rendered as the image it resolves to, as a collection's `image()` field arrives.
 */
export type SchemaHelpers = Omit<Helpers, "reference"> & {
  reference: (collection: CollectionName) => ReturnType<Helpers["reference"]>;
};

export type ChildrenConfig = "markdown" | Record<string, ComponentDefinition>;

export interface ComponentDefinition<
  T extends z.ZodType<object> = z.ZodType<object>,
  C extends ChildrenConfig = ChildrenConfig,
> {
  /**
   * The component's props, either as a Zod object or as a function handed the
   * schema helpers, exactly like astro's collection `schema`. Reach for the
   * function form only when a prop names an asset, a link, an anchor or an entry.
   * Left out, the component takes no props.
   */
  props?: T | ((helpers: SchemaHelpers) => T);
  /**
   * The `.astro` component that renders it, imported as the site imports it,
   * such as `"@/components/Hero.astro"`, or relative to `cms.config`.
   * Every MDX body can use it by name, with the schema's defaults applied.
   */
  component: string;
  children?: C;
  kind?: "flow" | "text";
  label?: string;
  /** What the component is for, shown when inserting and editing it. */
  description?: string;
  /**
   * The collections whose entries the component renders, such as `["projects"]`.
   * Selecting it in the admin links to them, since that is where its content is edited.
   */
  collections?: CollectionName[];
  /**
   * The prop that names an instance in the admin, such as `"title"`. Defaults to
   * the first required text prop with a value, then to any text prop with one.
   */
  summary?: string;
  icon?: IconName;
}

export type { CollectionSort, IconName };

/** What `cms.config` adds to one collection of the content config. */
export interface CollectionOptions {
  /**
   * How entries are ordered, both in the admin and for the site through
   * `sortEntries` from `astronaut-cms/content` (default: `{ by: "id" }`, astro's own
   * order). `{ by: "file" }` keeps the order of a `file()` collection's file, which
   * editors can then change.
   */
  sort?: CollectionSort;
  /** What the admin calls the collection (default: its name, title-cased). */
  label?: string;
  /** What the collection is for, shown in the admin and told to agents. */
  description?: string;
  icon?: IconName;
  /**
   * Preview path such as `"/blog/{id}/"`. For localized entries, `{locale}`
   * and `{slug}` split the id, as in `"/{locale}/blog/{slug}/"`.
   * On shared entries, `{locale}` opens one preview per content language.
   */
  preview?: string;
  /**
   * The top-level string or `localized()` field that titles an entry, such as `"title"`.
   * The admin lists entries and changes by it, a localized one in the default language,
   * and suggests a new entry's id from it. A collection of a single entry takes none.
   */
  titleField?: string;
  /**
   * Whether every entry sits under a language of the site's content languages,
   * such as `en/about` and `de/about`, which the admin then edits language by
   * language. Needs `i18n` in astro.config and a `glob()` collection.
   */
  localized?: boolean;
}

/**
 * One entry of the `collections` export of `cms.config`, keyed like the
 * collections of `content.config`, as {@link defineComponent} is one entry of
 * `components`.
 */
export function defineCollection(options: CollectionOptions): CollectionOptions {
  return options;
}

/** An entry of the admin's sidebar that leaves the admin, such as the site itself. */
export interface LinkOptions {
  label: string;
  /** A path of the site, such as `"/"`, or a full URL, opened in place of the admin. */
  href: string;
  icon?: IconName;
}

/** One link of the `sidebar` export of `cms.config`. */
export function defineLink(options: LinkOptions): LinkOptions {
  return options;
}

/** A page the site adds to the admin, which opens it below `pages/<key>/` within its own layout. */
export interface PageOptions {
  label: string;
  icon?: IconName;
  /**
   * The module whose default export renders the page, a React component taking
   * `PageProps` from `astronaut-cms/admin`, imported as the site imports it,
   * such as `"@/admin/shop/Page.tsx"`, or relative to `cms.config`. The admin
   * loads it on first use, with the stylesheets it imports.
   */
  component: string;
  /**
   * The module whose default export answers the page's requests on the server,
   * a {@link PageHandler}, imported as `component` is. It runs in the adapter's
   * runtime, so it may import what only that runtime has, and loads on the first
   * request of its page.
   */
  handler?: string;
}

/** What the admin renders a page's component with. */
export interface PageProps {
  /** The decoded path below the page's route, such as `["orders", "42"]`, empty on its start. */
  segments: string[];
}

/** One page of the `sidebar` export of `cms.config`. */
export function definePage(options: PageOptions): PageOptions {
  return options;
}

/** One entry of the `sidebar` export of `cms.config`, listed in the sidebar in the order of its keys. */
export type SidebarEntry = PageOptions | LinkOptions;

/** A page's `component` module as the admin imports it. */
export type PageModule = () => Promise<{ default: ComponentType<PageProps> }>;

/** A request of a page to its handler. */
export interface PageRequest {
  request: Request;
  /** The decoded path below the page's route, such as `["orders", "42"]`. */
  segments: string[];
  /** The signed-in editor, by their username at the Git provider. */
  editor: { login: string };
}

/**
 * Answers the requests of one page. Every request has passed the CMS sign-in
 * and, unless it is a `GET`, its same-origin check.
 */
export type PageHandler = (page: PageRequest) => Response | Promise<Response>;

/** The default export of a page's `handler` module. */
export function defineHandler(handler: PageHandler): PageHandler {
  return handler;
}

/** A page's `handler` module as the server imports it. */
export type PageHandlerModule = () => Promise<{ default: PageHandler }>;

/** Functions the admin runs at fixed points. */
export interface HooksOptions {
  /** Names each new upload. */
  uploadPath?: UploadPathHook;
  /** Flag files the site uses directly, such as automatically listed gallery photos. */
  isSiteMedia?: (file: MediaLocation) => boolean;
}

/** The `hooks` export of the public client module. */
export function defineHooks(hooks: HooksOptions): HooksOptions {
  return hooks;
}

/** A new upload, before it has a path of its own. */
export interface UploadPathRequest {
  /** The library the file goes to. */
  library: MediaLibraryId;
  /** Where the editor put it in that library, the folder that was open and the file's name. */
  path: string;
}

/**
 * The path a new upload is stored at, within the same library and with the same
 * type. Replacing a file keeps its path and never asks.
 */
export type UploadPathHook = (upload: UploadPathRequest) => string | Promise<string>;

/**
 * A failure of a page handler, whose message the page shows in its place, or
 * which rejects the `send` of its mutation.
 */
export function pageError(message: string, status: number): Response {
  return Response.json({ error: { message } }, { status });
}

/**
 * One entry of the `components` export of `cms.config`. The integration renders
 * it in MDX through a generated wrapper, which `astronaut-cms:components` exports.
 */
export function defineComponent<
  T extends z.ZodType<object> = z.ZodObject<{}>,
  C extends ChildrenConfig = never,
>(def: ComponentDefinition<T, C>): ComponentDefinition<T, C> {
  return def;
}
