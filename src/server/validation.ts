import { z } from "astro/zod";
import { resolveSchema, type RawCollection } from "@/internal/loader-stubs";
import { HttpError } from "@/server/errors";
import { arrayEntries } from "@/shared/content-parser";
import { errorMessage } from "@/shared/errors";
import { idError } from "@/shared/validation";
import type { ClientMediaConfig, MediaLibraryId } from "@/shared/media";
import { checkedAssets } from "@/shared/entry-assets";
import {
  fixedIds,
  isDataFormat,
  type CollectionManifestEntry,
  type EntryFormat,
} from "@/shared/types";
import { weakMemo } from "@/shared/memo";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";
import { validateBody } from "@/shared/body-validation";
import { checkEntry } from "@/shared/entry-checks";
import {
  diagnostic,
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
async function validateSchema(
  schema: z.ZodType | undefined,
  data: Record<string, unknown>,
): Promise<Diagnostic[]> {
  if (!schema) return [];

  const { customError, localeError } = z.config();
  const stock = new Set<string>();

  // Reached only where the schema has no message of its own.
  const error: z.core.$ZodErrorMap = (issue) => {
    const own = customError?.(issue);

    if (own) return own;

    const words = localeError?.(issue) ?? "Invalid input";

    // The admin knows nothing of a refinement.
    if (issue.code !== "custom") stock.add(typeof words === "string" ? words : words.message);

    return words;
  };

  try {
    const result = await schema.safeParseAsync(data, { error });

    return result.success ? [] : zodDiagnostics(result.error.issues, (text) => stock.has(text));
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

/** What the checks need to look things up, passed in so a backend can validate its own writes. */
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
            ref,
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
            leaf,
          ),
        );
    }),
  );

  return [...assets.flatMap(({ problem }) => (problem ? [problem] : [])), ...missing.flat()];
}

interface EntryWrite {
  col: CollectionManifestEntry;
  id: string;
  path: string;
  data: Record<string, unknown>;
  body: string;
  format: EntryFormat;
}

/** Everything that has to hold before an entry is written: a slug-safe id, {@link checkEntry}, and every asset and reference existing. */
export async function assertEntryWritable(source: ContentSource, write: EntryWrite): Promise<void> {
  const { col, id, path, data, body, format } = write;

  // A data file has nowhere to keep a body, so it would be dropped without a word.
  if (isDataFormat(format) && body.trim() !== "") {
    throw new ContentValidationError([diagnostic(`A ${format} entry has no body, only fields.`)]);
  }

  const parsed = validateBody(body, format, source.components);
  const { diagnostics, leaves } = checkEntry(col, { id, path, data, body: parsed });
  const idIssue = idError(id, "entry id");
  const invalidId = [...(idIssue ? [diagnostic(idIssue)] : []), ...fixedIdProblems(col, id)];

  if (invalidId.length) throw new ContentValidationError([...diagnostics, ...invalidId]);

  const rules = validationRules(source, col.name).then(({ schema }) =>
    validateSchema(schema, data),
  );
  const [site, references, assets] = await Promise.all([
    diagnostics.length ? rules.catch(() => []) : rules,
    checkReferences(
      source,
      leaves.filter(
        (leaf) => leaf.kind === "reference" && !(leaf.collection === col.name && leaf.value === id),
      ),
    ),
    checkAssets(source, checkedAssets(leaves, parsed.images, source.media, path)),
  ]);

  // Where both schemas reject a field, report the finding from the site.
  const paths = new Set(site.map(({ path }) => JSON.stringify(path ?? [])));
  const issues = [
    ...diagnostics.filter(
      ({ body, schema, path }) => body || !schema || !paths.has(JSON.stringify(path ?? [])),
    ),
    ...site,
    ...references,
    ...assets,
  ];

  if (issues.length) {
    const unique = new Map(
      issues.map((issue) => [JSON.stringify([issue.body, issue.path, issue.message]), issue]),
    );

    throw new ContentValidationError([...unique.values()]);
  }
}

// A localized singleton's pattern also matches a folder that names no language.
function fixedIdProblems(col: CollectionManifestEntry, id: string): Diagnostic[] {
  const ids = fixedIds(col);

  if (ids.length === 0 || ids.includes(id)) return [];

  return [
    diagnostic(`"${col.name}" only allows these entries: ${ids.map((i) => `"${i}"`).join(", ")}.`),
  ];
}

export function assertEntryOptional(col: CollectionManifestEntry, id: string): void {
  if (col.fixedEntries?.some((entry) => entry.id === id && entry.required)) {
    throw new ContentValidationError([
      diagnostic(`"${col.name}" requires "${id}". Edit this entry in place.`),
    ]);
  }
}
