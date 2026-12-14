import type { z } from "astro/zod";
import { resolveSchema, type RawCollection } from "@/internal/loader-stubs";
import { HttpError } from "@/server/errors";
import { arrayEntries } from "@/shared/content-parser";
import { errorMessage } from "@/shared/errors";
import { idError } from "@/shared/validation";
import { singletonIds, type CollectionManifestEntry, type EntryFormat } from "@/shared/types";
import type { ClientMediaConfig, MediaLibraryId } from "@/shared/media";
import { checkedAssets } from "@/shared/entry-assets";
import { weakMemo } from "@/shared/memo";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";
import { validateBody } from "@/shared/body-validation";
import { checkEntry } from "@/shared/entry-checks";
import {
  diagnostic,
  formatDiagnostic,
  zodDiagnostics,
  ContentValidationError,
  type Diagnostic,
} from "@/shared/diagnostics";
import type { ComponentSchemaMap } from "@/shared/field-schema";

// A reloaded content config supplies new collection objects and therefore new rules.
const rulesFor = weakMemo((collection: RawCollection) => ({
  schema: resolveSchema(collection),
  parse: collection.loader?.__cmsCustomParser,
}));

async function validationRules(source: ContentSource, name: string) {
  try {
    const { collections } = await source.loadCollections();
    const collection = collections[name];

    if (!collection || !Object.hasOwn(collections, name)) throw new Error("Missing collection");

    return rulesFor(collection);
  } catch (cause) {
    throw new HttpError(`Could not load the site validation rules for "${name}".`, "internal", {
      cause,
    });
  }
}

/** Run custom rules on the source values. Transformed outputs belong to Astro, never to the file. */
async function validateSchema(schema: z.ZodType | undefined, data: Record<string, unknown>) {
  if (!schema) return [];

  try {
    const result = await schema.safeParseAsync(data);

    return result.success ? [] : zodDiagnostics(result.error.issues);
  } catch (cause) {
    throw new HttpError("The site validation rules could not run.", "internal", { cause });
  }
}

export async function assertSourceWritable(
  source: ContentSource,
  name: string,
  text: string,
): Promise<void> {
  const { schema, parse } = await validationRules(source, name);

  if (!parse) return;

  let records: Awaited<ReturnType<typeof parse>>;

  try {
    records = await parse(text);
  } catch (error) {
    throw new ContentValidationError([diagnostic(errorMessage(error))]);
  }

  const { entries, invalid } = Array.isArray(records)
    ? arrayEntries(records)
    : { entries: Object.entries(records), invalid: [] };

  if (invalid.length) throw new ContentValidationError(invalid);

  for (const [id, data] of entries) {
    if (id === "$schema" && typeof data === "string") continue;

    const errors = await validateSchema(schema, data);

    if (errors.length) {
      throw new ContentValidationError(
        errors.map(({ message, path }) => diagnostic(message, [id, ...(path ?? [])])),
      );
    }
  }
}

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
  loadCollections(): Promise<{ collections: Record<string, RawCollection> }>;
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

async function checkAssets(source: ContentSource, assets: ReturnType<typeof checkedAssets>) {
  const valid = assets.filter((asset) => !asset.problem);
  const libraries = Map.groupBy(valid, ({ location }) => location.library);
  const missing = await Promise.all(
    libraries.entries().map(async ([library, files]) => {
      const paths = new Set(files.map(({ location }) => location.path));
      const found = await source.existingMedia(library, [...paths]);

      return files
        .filter(({ location }) => !found.has(location.path))
        .map(({ leaf }) =>
          diagnostic(
            `"${leaf.value}" is not in the media library. Upload the file or select another.`,
            leaf.path,
          ),
        );
    }),
  );

  return [...assets.flatMap(({ problem }) => (problem ? [problem] : [])), ...missing.flat()];
}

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
  const parsed = validateBody(body, format, source.components);
  const { diagnostics, leaves } = checkEntry(col, { id, path, data, body: parsed });
  const invalidId = [...validateEntryId(id), ...singletonIdProblems(col, id)];

  if (invalidId.length) return [...diagnostics, ...invalidId];

  const [errors, references, assets] = await Promise.all([
    diagnostics.length
      ? []
      : validationRules(source, col.name).then(({ schema }) => validateSchema(schema, data)),
    checkReferences(
      source,
      leaves.filter(
        (leaf) => leaf.kind === "reference" && !(leaf.collection === col.name && leaf.value === id),
      ),
    ),
    checkAssets(source, checkedAssets(leaves, parsed.images, source.media, path)),
  ]);

  const issues = [...diagnostics, ...errors, ...references, ...assets];

  return [...new Map(issues.map((issue) => [formatDiagnostic(issue), issue])).values()];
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
