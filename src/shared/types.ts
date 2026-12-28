import { extname, join, relative } from "pathe";
import type { icons } from "lucide-react";
// The `.js` extension, since picomatch has no exports map for node to resolve the subpath with.
import picomatch from "picomatch/posix.js";
import { isRecord, type FieldSchema } from "@/shared/field-schema";
import { joinLocale, splitLocale, type ContentI18n } from "@/shared/i18n";
import { weakMemo } from "@/shared/memo";
import { getFileExtension, isWithinDir, projectPath } from "@/shared/paths";
import { slugId } from "@/shared/validation";

const CONTENT_FORMATS = ["md", "mdx", "mdoc"] as const;
const DATA_FORMATS = ["json", "yaml", "yml", "toml"] as const;
export const ALL_FORMATS = [...CONTENT_FORMATS, ...DATA_FORMATS] as const;
/** Compiles only when `T` is `never`: the drift checks against astro and the editor. */
export type AssertNever<_T extends never> = void;

export type DataFormat = (typeof DATA_FORMATS)[number];
export type EntryFormat = (typeof ALL_FORMATS)[number];

/** A file extension as one of the formats the CMS knows, or null for anything else. */
export function asEntryFormat(value: string): EntryFormat | null {
  return ALL_FORMATS.find((format) => format === value) ?? null;
}

export const isDataFormat = (value: string): value is DataFormat =>
  DATA_FORMATS.some((format) => format === value);

/** The data format of the file at `path`, or null for any other. */
export function dataFormatOf(path: string): DataFormat | null {
  const extension = getFileExtension(path);

  return isDataFormat(extension) ? extension : null;
}

type CollectionType = "content" | "data";
export type FileEntryLayout = "array" | "object";
/**
 * How a loader reads a collection: a file per entry (`glob`), every entry in one data file (`file`),
 * or one file in the site's own format, edited as text (`source`).
 */
type LoaderType = "glob" | "file" | "source";

/**
 * How entries are ordered on the site and in the admin: by `id` as astro stores them, `natural`
 * (digit runs as numbers), `file` order of a `file()` collection, or a top-level `field`
 * (like `natural`, then by id, entries lacking a value last).
 */
export type CollectionSort = { by: "id" | "natural" | "file" } | { by: "field"; field: string };

/** Astro supplies the type of the site's public client module. */
export interface IconRegistry {}

type RegisteredIcons = IconRegistry extends { client: { icons: infer I } } ? I : {};

/** A registered site icon or a canonical Lucide name, such as "House". */
export type IconName = Extract<keyof (typeof icons & RegisteredIcons), string>;

/** Astro's own order, which a collection keeps unless `cms.config` names another. */
export const DEFAULT_SORT: CollectionSort = { by: "id" };

const naturalCollator = new Intl.Collator(undefined, { numeric: true });

// The host's locale, which astro sorts its store with.
const compareAsAstro = (a: string, b: string): number => a.localeCompare(b);

/** Compares two entry ids or folder names under `sort`, as astro does unless it is natural. */
export function compareIds(sort: CollectionSort): (a: string, b: string) => number {
  return sort.by === "natural" ? naturalCollator.compare : compareAsAstro;
}

type SortKey = number | string | undefined;

/** A value as a sort compares it: a date by its time, a reference by its id, a boolean as text, anything not scalar as missing. */
export function sortKey(value: unknown): SortKey {
  if (value instanceof Date || typeof value === "number") {
    const key = Number(value);

    return Number.isFinite(key) ? key : undefined;
  }

  // Astro loads a reference as `{ collection, id }`, while the admin reads the id.
  if (isRecord(value) && typeof value.collection === "string" && typeof value.id === "string") {
    return value.id;
  }

  return typeof value === "string" || typeof value === "boolean" ? String(value) : undefined;
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (a === undefined || b === undefined) return Number(a === undefined) - Number(b === undefined);

  return typeof a === "number" && typeof b === "number"
    ? a - b
    : naturalCollator.compare(String(a), String(b));
}

/** Entries in `sort` order, ties by id as astro orders them and entries lacking a key last. */
export function orderEntries<E extends { id: string }>(
  entries: readonly E[],
  sort: CollectionSort,
  value: (entry: E, field: string) => unknown,
  fileOrder: readonly string[] = [],
): E[] {
  if (sort.by === "id" || sort.by === "natural") {
    const compare = compareIds(sort);

    return entries.toSorted((a, b) => compare(a.id, b.id));
  }

  const rank = new Map(fileOrder.map((id, index) => [id, index]));
  const key = (entry: E): SortKey =>
    sort.by === "field" ? sortKey(value(entry, sort.field)) : rank.get(entry.id);

  return entries
    .map((entry) => ({ entry, key: key(entry) }))
    .sort((a, b) => compareKeys(a.key, b.key) || compareAsAstro(a.entry.id, b.entry.id))
    .map(({ entry }) => entry);
}

/** One content collection, extracted from the user's `content.config.ts` in Node and shipped to the admin. */
export interface CollectionManifestEntry {
  name: string;
  type: CollectionType;
  schema: FieldSchema | null;
  loaderType: LoaderType;
  loaderPattern: string | string[] | null;
  /** Where a `glob()` loader reads from, `""` for the project root, null for any other loader. */
  loaderBase: string | null;
  /** The file a `file()` loader reads, of a file or a source collection, null for any other. */
  loaderFileName: string | null;
  sort: CollectionSort;
  /** The content languages of a localized collection, see `CollectionOptions.localized`, null for any other. */
  i18n: ContentI18n | null;
  /** Files named by the loader, null for open collections. */
  fixedEntries: FixedEntry[] | null;
  icon?: IconName;
  label?: string;
  description?: string;
  /** Path of an entry's page on the site, see `CollectionOptions.preview`. */
  preview?: string;
  /** The field that titles an entry, see `CollectionOptions.titleField`. */
  titleField?: string;
  /** The language a `localized()` title field is read in, the default content language. */
  titleLocale?: string;
}

export type CollectionManifest = Record<string, CollectionManifestEntry>;

/** A file a glob collection's loader loads, under the id astro gives it. */
export interface GlobEntry {
  id: string;
  format: EntryFormat;
  /** Project-relative path of the file. */
  path: string;
}

interface FixedEntry extends GlobEntry {
  required: boolean;
}

/** Where a walk for a glob collection's files has to look, see {@link globRoots}. */
interface GlobRoot {
  /** Project-relative, `""` for the project root. */
  path: string;
  /** Whether this is the one file a literal pattern names rather than a directory. */
  file: boolean;
}

/** Literal files are required. A language wildcard allows missing translations. */
export function findFixedEntries(
  col: Pick<CollectionManifestEntry, "loaderType" | "loaderPattern" | "loaderBase" | "i18n">,
): FixedEntry[] | null {
  const patterns = loaderPatterns(col);
  const [pattern] = patterns;

  if (col.loaderType !== "glob" || !pattern || patterns.some(isExclusion)) return null;

  const roots = globRoots(col);

  if (roots.every((root) => root.file)) {
    const files = roots.map(({ path }) => globEntry(col, path));

    if (!files.every((file) => file !== null)) return null;

    if (new Set(files.map((file) => file.id)).size !== files.length) {
      throw new Error(`Multiple files resolve to the same entry id: ${patterns.join(", ")}`);
    }

    return files.map((file) => ({ ...file, required: true }));
  }

  const slash = pattern.indexOf("/");
  const file = pattern.slice(slash + 1);
  const { i18n } = col;

  if (!i18n || patterns.length !== 1 || slash < 0 || picomatch.scan(file).isGlob) return null;

  const entries = i18n.locales.map((locale) => {
    const entry = globEntry(col, projectPath(collectionBase(col), joinLocale(locale, file)));

    return entry && { ...entry, required: locale === i18n.defaultLocale };
  });

  return entries.every((entry) => entry !== null) ? entries : null;
}

/** Open one logical entry directly, preferring its default language. */
export function singletonEntry(col: CollectionManifestEntry | undefined): GlobEntry | undefined {
  if (!col?.fixedEntries) return;

  const { fixedEntries, i18n } = col;
  const [first] = fixedEntries;

  if (fixedEntries.length === 1) return first;

  if (!first || !i18n) return;

  const { slug } = splitLocale(first.id, i18n.locales);

  if (fixedEntries.some(({ id }) => splitLocale(id, i18n.locales).slug !== slug)) return;

  return fixedEntries.find(({ id }) => id === joinLocale(i18n.defaultLocale, slug)) ?? first;
}

export const fixedIds = (col: CollectionManifestEntry): string[] =>
  col.fixedEntries?.map((entry) => entry.id) ?? [];

// Astro's glob loader skips its legacy content config wherever a pattern matches it.
const ASTRO_CONFIG_FILES = new Set(["js", "ts", "mjs"].map((ext) => `src/content/config.${ext}`));

type GlobCollection = Pick<CollectionManifestEntry, "loaderPattern" | "loaderBase">;

/** A glob collection's patterns, none for a loader that is neither `glob()` nor `file()`. */
export function loaderPatterns(col: Pick<CollectionManifestEntry, "loaderPattern">): string[] {
  return [col.loaderPattern ?? []].flat();
}

// Same distinction as Astro's glob watcher. A leading !(...) is an extglob.
const isExclusion = (pattern: string) => pattern.startsWith("!") && !pattern.startsWith("!(");

const globPatterns = weakMemo((col: Pick<CollectionManifestEntry, "loaderPattern">) => {
  const patterns = loaderPatterns(col);

  return {
    include: patterns.filter((pattern) => !isExclusion(pattern)),
    exclude: patterns.filter(isExclusion).map((pattern) => pattern.slice(1)),
  };
});

/** Whether astro's `glob()` loader of `col` loads a project-relative `path`, by its `!` patterns, dotfiles and base. */
export const globMatcher = weakMemo((col: GlobCollection) => {
  // Astro's walk skips an ignored directory whole, so a pattern ignores what lies below it too.
  const { include, exclude } = globPatterns(col);
  const ignore = exclude.flatMap((pattern) => [pattern, `${pattern}/**`]);
  const isMatch = picomatch(include, { ignore });
  const base = collectionBase(col);

  return (path: string) => {
    const entry = relative(base, path);

    return !entry.startsWith("../") && !ASTRO_CONFIG_FILES.has(path) && isMatch(entry);
  };
});

/** Where a walk for a glob collection's files has to look: the static prefix of each pattern, or its literal file. */
export const globRoots = weakMemo((col: GlobCollection): GlobRoot[] => {
  const roots = globPatterns(col).include.map((p) => {
    const { base, isGlob } = picomatch.scan(p, { unescape: true });

    return { path: projectPath(collectionBase(col), base), file: !isGlob };
  });

  return roots.filter(
    (root, index) =>
      roots.findIndex((other) => other.path === root.path) === index &&
      !roots.some((dir) => !dir.file && dir.path !== root.path && isWithinDir(root.path, dir.path)),
  );
});

/** The id astro's default `generateId` gives the base-relative `entry`: its `slug`, else its slugged path without the extension and `/index`. */
function astroEntryId(entry: string, data?: Record<string, unknown>): string {
  // Astro stringifies whatever the slug holds.
  // oxlint-disable-next-line no-base-to-string
  if (data?.slug) return String(data.slug);

  return slugId(entry.slice(0, entry.length - extname(entry).length)).replace(/\/index$/, "");
}

/** The id astro gives the entry in a glob collection's project-relative `path`, holding `data`. */
export function globEntryId(
  col: Pick<CollectionManifestEntry, "loaderBase">,
  path: string,
  data?: Record<string, unknown>,
): string {
  return astroEntryId(relative(collectionBase(col), path), data);
}

/** The entry a glob loader makes of the file at `path`, or null for one it does not load or the CMS cannot read. */
export function globEntry(col: GlobCollection, path: string): GlobEntry | null {
  const format = asEntryFormat(getFileExtension(path));

  return format && globMatcher(col)(path) ? { id: globEntryId(col, path), format, path } : null;
}

/** One problem for each id that astro gives several files, since the CMS could not tell which one to edit. */
export function duplicateIdProblems(
  collection: string,
  entries: readonly Pick<GlobEntry, "id" | "path">[],
): string[] {
  return [...Map.groupBy(entries, (entry) => entry.id)]
    .filter(([, group]) => group.length > 1)
    .map(
      ([id, group]) =>
        `The files ${group.map(({ path }) => `"${path}"`).join(", ")} of the "${collection}" collection all become the entry "${id}".`,
    );
}

/** Project-relative directory a glob loader reads from, the project root (`""`) by default. */
export function collectionBase(col: Pick<CollectionManifestEntry, "loaderBase">): string {
  return col.loaderBase ?? "";
}

/**
 * Project-relative path an entry's content goes to: the shared container of a file collection,
 * else the file a literal pattern names for the id, else the id with the format's extension.
 */
export function entryFilePath(
  collection: CollectionManifestEntry,
  id: string,
  format: EntryFormat,
): string {
  if (collection.loaderType === "file" && collection.loaderFileName) {
    return collection.loaderFileName;
  }

  const literal = globRoots(collection).find(
    (root) =>
      root.file &&
      getFileExtension(root.path) === format &&
      globEntryId(collection, root.path) === id,
  );

  return literal?.path ?? join(collectionBase(collection), `${id}.${format}`);
}

/** An entry's title, the value of its collection's `titleField`, in `titleLocale` for a localized one. */
export function entryTitle(
  data: Record<string, unknown> | undefined,
  col: Pick<CollectionManifestEntry, "titleField" | "titleLocale"> | undefined,
): string | undefined {
  const value = col?.titleField === undefined ? undefined : data?.[col.titleField];
  const text = col?.titleLocale !== undefined && isRecord(value) ? value[col.titleLocale] : value;

  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

export interface EntryMeta {
  title?: string;
  id: string;
  collection: string;
  format: EntryFormat;
  /** Project-relative path of the file holding the entry. */
  path: string;
}

/** A file collection's container, as the admin needs to know it. */
export interface FileCollectionInfo {
  layout: FileEntryLayout;
  /** The version shared by every entry of the container, which a reorder of the whole file is based on. */
  version?: string;
}

export interface EntryContent {
  id: string;
  /** Project-relative path of the file holding the entry. */
  path: string;
  data: Record<string, unknown>;
  body: string;
  format: EntryFormat;
  /** What this read saw, opaque and only to be handed back to the save that follows. */
  version?: string;
}

export interface SaveEntryRequest {
  data: Record<string, unknown>;
  body: string;
  format: EntryFormat;
  /** Refuse the write if the entry already exists. */
  createOnly?: boolean;
  /**
   * The {@link EntryContent.version} this edit was made against, so a write cannot silently
   * discard one that landed meanwhile. Opaque, and absent means "whatever is there now".
   */
  expectedVersion?: string;
}

/** The file of a source collection, as text. */
export interface SourceContent {
  /** Project-relative path of the file. */
  path: string;
  /** Empty for a file that does not exist yet. */
  content: string;
  /** See {@link EntryContent.version}, absent for a file that does not exist yet. */
  version?: string;
}

/** One file in the media library, addressed relative to the library root. */
export interface MediaFile {
  path: string;
  /** Absent where a listing does not name it. */
  size?: number;
  /** The content version for cache revalidation and conditional deletion when supported. */
  version?: string;
  /** The name of this version's thumbnail where the build made one, see `thumbnailPath`. */
  thumbnail?: string;
  /** When an object-store file was written, in milliseconds since the epoch, which cleanup's grace period counts from. */
  modified?: number;
}

/** A deletion that can still be undone, which only an object-store library has. */
export interface TrashedFile {
  /** Opaque to the caller, and what restoring or purging addresses. */
  id: string;
  /** Where restoring would put it back. */
  path: string;
  size: number;
  /** Epoch milliseconds the file was deleted. */
  deletedAt: number;
}

export type ChangeKind = "added" | "modified" | "deleted" | "renamed";

export interface ReviewFile {
  text?: string;
  url?: string;
  image?: string;
  size?: number;
}

/** Exact versions in a comparison. A missing side means the file did not exist. */
export interface ChangeDetail {
  before?: ReviewFile;
  after?: ReviewFile;
}

/** One changed file in the pending changeset. */
export interface FileChange {
  path: string;
  kind: ChangeKind;
  /** Previous path, for a rename. */
  previousPath?: string;
  /** Local files have no immutable commit to identify their contents. */
  version?: string;
  /** Only the editor changed it, so publishing does not ask to open it. */
  preReviewed?: boolean;
}

/** Every path a change touches, both of a rename. */
export const changedPaths = ({ path, previousPath }: FileChange): string[] =>
  previousPath === undefined ? [path] : [path, previousPath];

/** One commit status or check run, reduced to what deciding whether a preview is ready needs. */
export interface CommitCheck {
  name: string;
  state: "pending" | "success" | "failure";
  /** Where the provider links it, such as a build log or the deployment. */
  url?: string;
}

/** The draft branch, deployed as the preview, or the default branch, deployed as the site. */
export const DEPLOYMENT_TARGETS = ["preview", "production"] as const;
export type DeploymentTarget = (typeof DEPLOYMENT_TARGETS)[number];

/**
 * Where the deployment of a branch's head stands: `idle` when it is only built on request,
 * `queued` while no host has reported on it, and `unknown` when none ever did.
 */
export interface Deployment {
  revision?: string;
  state: "idle" | "queued" | "pending" | "success" | "failure" | "unknown";
  /** Where the last build of an `idle` draft stands, which lacks what was saved since. */
  earlier?: Deployment["state"];
  /** The first failed check's link, typically its build log. */
  url?: string;
}

/** Paths that the loader would read back under this id. */
export function entryCandidates(col: CollectionManifestEntry, id: string): GlobEntry[] {
  if (!id) return [];

  if (col.fixedEntries) return col.fixedEntries.filter((entry) => entry.id === id);

  return ALL_FORMATS.map((format) => globEntry(col, entryFilePath(col, id, format))).filter(
    (entry): entry is GlobEntry => entry?.id === id,
  );
}

/** Before an id is known, only fixed entries and file loaders constrain the format. */
export function entryFormats(col: CollectionManifestEntry, id?: string): EntryFormat[] {
  if (col.loaderType === "source") return [];

  if (col.loaderFileName) {
    const format = dataFormatOf(col.loaderFileName);

    return format ? [format] : [];
  }

  if (id !== undefined) return entryCandidates(col, id).map((entry) => entry.format);

  if (col.fixedEntries) return [...new Set(col.fixedEntries.map((entry) => entry.format))];

  return [...ALL_FORMATS];
}
