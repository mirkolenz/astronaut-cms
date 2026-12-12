import { statSync } from "node:fs";
import { join } from "pathe";
import { errorMessage } from "@/shared/errors";
import { diagnostic, formatDiagnostic, type Diagnostic } from "@/shared/diagnostics";
import { getFileExtension } from "@/shared/paths";
import {
  mediaLibrary,
  remoteMediaUrl,
  repoOnlyRefusal,
  type ClientMediaConfig,
  type MediaLocation,
} from "@/shared/media";
import { libraryPathError } from "@/shared/validation";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";
import { declaredAssets, type DeclaredAsset } from "@/shared/entry-assets";
import { checkEntry } from "@/shared/entry-checks";
import { ASTRO_IMAGE_FORMATS } from "@/shared/image-formats";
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
    const assets = declaredAssets(leaves, entry.body?.images ?? [], media, entry.file).map(
      (asset) => ({ ...asset, problem: formProblem(asset, media) }),
    );

    return { entry, diagnostics, assets };
  });
  const referenced = checked.flatMap(({ assets }) =>
    assets.flatMap(({ leaf, location, problem }) =>
      problem === null && location ? [{ kind: leaf.kind, location }] : [],
    ),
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
    const missing = assets.flatMap(
      ({ leaf, location, problem }) =>
        problem ?? (location && !exists(location) ? [unresolvable(leaf, location, media)] : []),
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

/**
 * Why an asset reference cannot name a usable file, whatever the library holds,
 * or null when only its existence is left to check.
 */
function formProblem(
  { leaf, location }: DeclaredAsset,
  media: ClientMediaConfig,
): Diagnostic[] | null {
  const { kind, value, repoOnly, path } = leaf;

  if (!location) return [diagnostic(`"${value}" does not address a media library.`, path)];

  if (location.library === "s3" && repoOnly) return [diagnostic(repoOnlyRefusal(value), path)];

  const valid =
    libraryPathError(location.path, mediaLibrary(media, location.library).extensions) === null &&
    (kind !== "image" ||
      ASTRO_IMAGE_FORMATS.some(
        (format) => format === getFileExtension(location.path).toLowerCase(),
      ));

  return valid ? null : [unresolvable(leaf, location, media)];
}

/** A reference the build cannot resolve, naming where it was looked for. */
function unresolvable(
  { kind, value, path }: ResolvableLeaf,
  location: MediaLocation,
  media: ClientMediaConfig,
): Diagnostic {
  const directory = mediaLibrary(media, location.library).directory;
  const where =
    location.library === "repo"
      ? `the media directory ("${media.repo.directory}")`
      : directory != null
        ? `the object store's dev directory ("${directory}"). Fetch it with "astronaut-cms media pull"`
        : `the object store. Upload it with "astronaut-cms media push"`;
  const article = kind === "image" ? "an image" : "a file";

  return diagnostic(`"${value}" cannot be resolved as ${article} in ${where}.`, path);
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
