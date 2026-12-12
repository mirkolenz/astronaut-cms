import { idError } from "@/shared/validation";
import {
  describeMediaRef,
  mediaPath,
  repoOnlyRefusal,
  type ClientMediaConfig,
  type MediaLibraryId,
} from "@/shared/media";
import { singletonIds, type CollectionManifestEntry, type EntryFormat } from "@/shared/types";
import { isAsset, type ResolvableLeaf } from "@/shared/resolvable-leaves";
import { validateBody } from "@/shared/body-validation";
import { checkEntry } from "@/shared/entry-checks";
import { diagnostic, ContentValidationError, type Diagnostic } from "@/shared/diagnostics";
import type { ComponentSchemaMap } from "@/shared/field-schema";

/**
 * What the checks need to look things up. The storage backend is passed in
 * rather than taken from `getStorage()` so that the backend itself can validate
 * its own writes without depending on the module that constructs it.
 */
export interface MediaSource {
  /** Which of `paths` the library holds, which is all a check needs. */
  existingMedia(paths: readonly string[]): Promise<Set<string>>;
}

export interface ContentSource {
  existingMedia(library: MediaLibraryId, paths: readonly string[]): Promise<Set<string>>;
  /** Null for a source collection, whose ids only the site's parser knows. */
  listEntries(collection: string): Promise<{ id: string }[]> | null;
  /** How an asset value addresses the libraries. */
  media: ClientMediaConfig;
  /** The components a body may use, with the prop schemas their values follow. */
  components: ComponentSchemaMap;
}

/** An entry id must be a safe, slug-like path (the same rule the storage layer enforces). */
function validateEntryId(id: string): Diagnostic[] {
  const error = idError(id, "entry id");

  return error ? [diagnostic(error)] : [];
}

/** A reorder must list every existing id exactly once: no unknown, missing, or duplicate ids. */
export function validateReorder(existing: string[], ids: string[]): Diagnostic[] {
  const existingSet = new Set(existing);
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const id of ids) (seen.has(id) ? duplicates : seen).add(id);

  const unknown = [...seen.difference(existingSet)];
  const missing = [...existingSet.difference(seen)];
  const diagnostics: Diagnostic[] = [];

  if (unknown.length) diagnostics.push(diagnostic(`Unknown entry id(s): ${unknown.join(", ")}.`));

  if (missing.length) {
    diagnostics.push(
      diagnostic(`Every entry must appear exactly once; missing: ${missing.join(", ")}.`),
    );
  }

  if (duplicates.size) {
    diagnostics.push(diagnostic(`Duplicate entry id(s): ${[...duplicates].join(", ")}.`));
  }

  return diagnostics;
}

async function checkReferences(
  source: ContentSource,
  references: ResolvableLeaf[],
): Promise<Diagnostic[]> {
  const byCollection = Map.groupBy(references, (ref) => ref.collection ?? "");

  const groups = await Promise.all(
    [...byCollection].map(async ([collection, refs]) => {
      const listed = source.listEntries(collection);

      // An id the CMS cannot check is left to the site's build, which resolves it.
      if (!listed) return [];

      const ids = new Set((await listed).map((e) => e.id));

      return refs
        .filter((ref) => !ids.has(ref.value))
        .map((ref) =>
          diagnostic(
            `references "${ref.value}", which does not exist in collection "${collection}".`,
            ref.path,
          ),
        );
    }),
  );

  return groups.flat();
}

/**
 * An `image`/`file` field must name a file in the media library, and nothing
 * else. This is not a house rule: the site resolves these values through the
 * library alone, either a map rooted at the media directory or a URL under the
 * configured public base (see `virtual:astronaut-cms/assets`), so a value that
 * addresses anything else cannot resolve at render time no matter what the file
 * system or the bucket holds. With a repository library a build takes it
 * further and refuses to start, since the same walk decides what is bundled.
 */
async function checkAssets(
  source: ContentSource,
  assets: ResolvableLeaf[],
  base?: string,
): Promise<Diagnostic[]> {
  if (assets.length === 0) return [];

  const located = assets.map((asset) => ({
    asset,
    location: mediaPath(asset.value, source.media, base),
  }));
  // Each library a value names is asked once, about the values that name it.
  const requested = Map.groupBy(
    located.flatMap(({ location }) => location ?? []),
    (location) => location.library,
  );
  const paths = new Map(
    await Promise.all(
      requested.entries().map(async ([library, locations]) => {
        const found = await source.existingMedia(
          library,
          locations.map(({ path }) => path),
        );

        return [library, found] as const;
      }),
    ),
  );

  return located.flatMap(({ asset, location }) => {
    if (location == null) {
      return diagnostic(
        `"${asset.value}" does not address a media library. An asset value must be ${describeMediaRef(source.media)}; upload the file there and use the reference the media library reports.`,
        asset.path,
      );
    }

    if (asset.repoOnly && location.library !== "repo") {
      return diagnostic(repoOnlyRefusal(asset.value), asset.path);
    }

    if (!paths.get(location.library)?.has(location.path)) {
      return diagnostic(
        `"${asset.value}" is not in the media library. Use a path the media library reports.`,
        asset.path,
      );
    }

    return [];
  });
}

/**
 * Cross-resource integrity for the fields the lowered schema can only type as
 * `string`: a `reference` must resolve to an existing entry and an `image`/`file`
 * to a file in the media library. These are the values a model can get past the
 * tool's JSON Schema while still pointing at nothing, so they are checked here
 * rather than by the schema.
 */
async function checkResolvableLeaves(
  source: ContentSource,
  leaves: ResolvableLeaf[],
  base?: string,
): Promise<Diagnostic[]> {
  if (leaves.length === 0) return [];

  const [references, assets] = await Promise.all([
    checkReferences(
      source,
      leaves.filter((l) => l.kind === "reference"),
    ),
    checkAssets(source, leaves.filter(isAsset), base),
  ]);

  return [...references, ...assets];
}

// --- Entry writes ----------------------------------------------------------

interface EntryWrite {
  col: CollectionManifestEntry;
  id: string;
  /** Project-relative path of the file the entry is written to. */
  path: string;
  data: Record<string, unknown>;
  body: string;
  format: EntryFormat;
}

/**
 * Everything that has to hold before an entry may be written: a slug-safe id,
 * the rules of {@link checkEntry}, and every asset and reference, from the
 * frontmatter and from the component props alike, resolving to something that
 * exists. The two leaf sources are resolved together so the media library and
 * each referenced collection are listed once per write.
 */
async function validateEntryWrite(source: ContentSource, write: EntryWrite): Promise<Diagnostic[]> {
  const { col, id, path, data, body, format } = write;
  const { diagnostics, leaves } = checkEntry(col, {
    id,
    path,
    data,
    body: validateBody(body, format, source.components),
  });

  return [
    ...validateEntryId(id),
    ...singletonIdProblems(col, id),
    ...diagnostics,
    ...(await checkResolvableLeaves(source, leaves, path)),
  ];
}

// A localized singleton's pattern also matches a folder that names no language.
function singletonIdProblems(col: CollectionManifestEntry, id: string): Diagnostic[] {
  const ids = singletonIds(col);

  if (ids.length === 0 || ids.includes(id)) return [];

  return [
    diagnostic(
      `"${col.name}" is a singleton collection, whose only entries are ${ids.map((i) => `"${i}"`).join(", ")}.`,
    ),
  ];
}

/** Throws {@link ContentValidationError} unless the entry is safe to write. */
export async function assertEntryWritable(source: ContentSource, write: EntryWrite): Promise<void> {
  const diagnostics = await validateEntryWrite(source, write);

  if (diagnostics.length > 0) throw new ContentValidationError(diagnostics);
}

/**
 * Throws {@link ContentValidationError} for a singleton's main entry, which the
 * site cannot do without. A translation of it may go.
 */
export function assertEntryDeletable(col: CollectionManifestEntry, id: string): void {
  if (col.singleton?.main.id === id) {
    throw new ContentValidationError([
      diagnostic(`"${col.name}" is a singleton collection, whose entry "${id}" cannot be deleted.`),
    ]);
  }
}
