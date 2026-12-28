/** The rules an entry has to satisfy that need nothing but the entry, shared by the build and a save. */
import { validateAgainstSchema } from "@/shared/collection-schema";
import { checkAnchors } from "@/shared/anchors";
import type { BodyValidation } from "@/shared/body-validation";
import { diagnostic, type Diagnostic } from "@/shared/diagnostics";
import { localeOf } from "@/shared/i18n";
import { getFileExtension } from "@/shared/paths";
import { dataLeaves, type ResolvableLeaf } from "@/shared/resolvable-leaves";
import {
  collectionBase,
  globEntry,
  globEntryId,
  loaderPatterns,
  type CollectionManifestEntry,
} from "@/shared/types";

interface EntryCheck {
  diagnostics: Diagnostic[];
  /** The resolvable values of the data and the body, which only a lookup can check. */
  leaves: ResolvableLeaf[];
}

/**
 * A glob loader reads only the files its pattern matches, each under the id astro derives from it.
 * A write anywhere else, to a file astro names differently, or with a `slug` that renames the entry
 * adds an entry the site never sees under this id.
 */
function checkLoaded(
  col: CollectionManifestEntry,
  path: string,
  data: Record<string, unknown>,
  id: string | undefined,
): Diagnostic[] {
  if (col.loaderType !== "glob") return [];

  const loaded = globEntry(col, path);

  if (!loaded) {
    return [
      diagnostic(
        `The "${col.name}" collection loads only files matching "${loaderPatterns(col).join(", ")}" in "${collectionBase(col) || "."}", which "${path}" does not. Use an id and format the pattern matches.`,
      ),
    ];
  }

  if (col.i18n && localeOf(loaded.id, col.i18n.locales) === null) {
    return [
      diagnostic(
        `The "${col.name}" collection is localized, so the id "${loaded.id}" has to start with one of its languages: ${col.i18n.locales.join(", ")}.`,
      ),
    ];
  }

  if (id !== undefined && loaded.id !== id) {
    return [
      diagnostic(
        `Astro names the file "${path}" "${loaded.id}" rather than "${id}". Use "${loaded.id}" as the id.`,
      ),
    ];
  }

  if (!data.slug) return [];

  const astroId = globEntryId(col, path, data);

  return astroId === loaded.id
    ? []
    : [
        diagnostic(
          `Its "slug" field makes astro name this entry "${astroId}" rather than "${loaded.id}". Remove the field or set it to "${loaded.id}".`,
        ),
      ];
}

/** Astro imports the module an MDX file names as its `layout`, which would let content run any code. */
function checkLayout(path: string, data: Record<string, unknown>): Diagnostic[] {
  if (getFileExtension(path) !== "mdx" || !data.layout) return [];

  return [
    diagnostic(
      "Astro imports the layout of an MDX file as code. Set it in the page that renders the entry, or name the field differently.",
      ["layout"],
    ),
  ];
}

/**
 * Every finding about an entry that its own content decides: schema, layout, body subset, `#id` links and the id
 * astro loads the file under. `id` is the one a save names the entry by, omitted for a file read from disk.
 */
export function checkEntry(
  col: CollectionManifestEntry,
  entry: { path: string; data: Record<string, unknown>; body: BodyValidation | null; id?: string },
): EntryCheck {
  const { path, data, body, id } = entry;
  const leaves = [
    ...dataLeaves(col.schema, data),
    ...(body?.leaves.map((leaf) => ({ ...leaf, body: true as const })) ?? []),
  ];

  return {
    diagnostics: [
      ...checkLoaded(col, path, data, id),
      ...checkLayout(path, data),
      ...validateAgainstSchema(col, data),
      ...(body?.diagnostics.map((issue) => ({ ...issue, body: true as const })) ?? []),
      ...checkAnchors(leaves),
    ],
    leaves,
  };
}
