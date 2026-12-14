import { statSync } from "node:fs";
import { join } from "pathe";
import { errorMessage } from "@/shared/errors";
import { formatDiagnostic } from "@/shared/diagnostics";
import {
  mediaLibrary,
  remoteMediaUrl,
  type ClientMediaConfig,
  type MediaLocation,
} from "@/shared/media";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";
import { checkedAssets, unresolvable } from "@/shared/entry-assets";
import { checkEntry } from "@/shared/entry-checks";
import { inParallel } from "@/server/parallel";
import { upstreamFetch } from "@/server/upstream";
import type { ContentEntry } from "@/integration/content-files";
import type { CollectionManifest, GlobEntry } from "@/shared/types";

/** What {@link checkContent} finds. */
export interface ContentCheck {
  /** Content the admin would refuse to save, one line per finding. */
  problems: string[];
  /** Every library file a reference of the right form names, which a build bundles. */
  referenced: { kind: ResolvableLeaf["kind"]; location: MediaLocation }[];
}

/**
 * The entries on disk that the admin would refuse to save, their data or their
 * body, and the library files they reference. A developer can commit anything,
 * but an editor who opens such an entry could not save it again without first
 * removing what they did not write, so the build refuses it where the developer
 * sees it instead.
 */
export async function checkContent(
  entries: ContentEntry[],
  rootDir: string,
  media: ClientMediaConfig,
): Promise<ContentCheck> {
  const checked = entries.map((entry) => {
    const { diagnostics, leaves } = checkEntry(entry.collection, {
      path: entry.file,
      data: entry.data,
      body: entry.body,
    });
    const assets = checkedAssets(leaves, entry.body?.images ?? [], media, entry.file);

    return { entry, diagnostics, assets };
  });
  const referenced = checked.flatMap(({ assets }) =>
    assets
      .filter((asset) => !asset.problem)
      .map(({ leaf, location }) => ({ kind: leaf.kind, location })),
  );
  const remote = await remoteFiles(
    referenced.map(({ location }) => location),
    media,
  );
  const exists = (location: MediaLocation): boolean => {
    const directory = mediaLibrary(media, location.library).directory;

    return directory != null
      ? isRegularFile(join(rootDir, directory, location.path))
      : remote.has(location.path);
  };
  const problems = checked.flatMap(({ entry: { file, scope, body }, diagnostics, assets }) => {
    // A file collection holds many entries in one file, so its findings name the entry.
    const where = body ? file : `${file} (${scope})`;
    const missing = assets.flatMap((asset) =>
      asset.problem
        ? [asset.problem]
        : exists(asset.location)
          ? []
          : [unresolvable(asset.leaf, asset.location, media)],
    );

    return [...diagnostics, ...missing].map((d) => `${where}: ${formatDiagnostic(d)}`);
  });

  return { problems, referenced };
}

/**
 * The object-store files among `locations` that the bucket serves, asked of
 * `publicUrl` itself, which is what a build reads them from and needs no
 * credential. Empty in dev, whose store is a directory of the project.
 */
async function remoteFiles(
  locations: MediaLocation[],
  media: ClientMediaConfig,
): Promise<Set<string>> {
  const found = new Set<string>();
  const s3 = media.s3;

  if (!s3 || s3.directory != null) return found;

  const paths = new Set(locations.filter((l) => l.library === "s3").map((l) => l.path));

  await inParallel([...paths], async (path) => {
    const response = await upstreamFetch(remoteMediaUrl(path, s3.publicUrl), {
      method: "HEAD",
    }).catch((error: unknown) => {
      throw new Error(`${path}: HEAD failed: ${errorMessage(error)}`, { cause: error });
    });

    if (response.ok) found.add(path);
    else if (response.status !== 404) throw new Error(`${path}: HEAD ${response.status}`);
  });

  return found;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/**
 * The missing files of every singleton. `required` holds its main file, which
 * the site reads by its id, so a build without it would fail there instead, less
 * legibly. `translations` holds the other languages', which fall back to it.
 */
export function missingSingletons(
  collections: CollectionManifest,
  entries: ContentEntry[],
): { required: string[]; translations: string[] } {
  const present = new Set(entries.map((entry) => entry.file));
  const singletons = Object.values(collections).flatMap(({ name, singleton }) =>
    singleton ? [{ name, ...singleton }] : [],
  );
  const missing = (files: GlobEntry[], name: string) =>
    files
      .filter(({ path }) => !present.has(path))
      .map(({ path }) => `${path}: the singleton collection "${name}" needs this file.`);

  return {
    required: singletons.flatMap(({ name, main }) => missing([main], name)),
    translations: singletons.flatMap(({ name, translations }) => missing(translations, name)),
  };
}
