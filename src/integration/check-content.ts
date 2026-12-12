import { statSync } from "node:fs";
import { join } from "pathe";
import { errorMessage } from "@/shared/errors";
import { diagnostic, formatDiagnostic, type Diagnostic } from "@/shared/diagnostics";
import { getFileExtension } from "@/shared/paths";
import {
  mediaLibrary,
  mediaPath,
  remoteMediaUrl,
  repoOnlyRefusal,
  type ClientMediaConfig,
  type MediaLocation,
} from "@/shared/media";
import { libraryPathError } from "@/shared/validation";
import { isAsset, type ResolvableLeaf } from "@/shared/resolvable-leaves";
import { checkEntry } from "@/shared/entry-checks";
import { ASTRO_IMAGE_FORMATS } from "@/shared/image-formats";
import { inParallel } from "@/server/parallel";
import type { ContentEntry } from "@/integration/content-files";
import type { CollectionManifest, GlobEntry } from "@/shared/types";

/**
 * The entries on disk that the admin would refuse to save, their data or their
 * body, one line per finding. A developer can commit anything, but an editor who
 * opens such an entry could not save it again without first removing what they
 * did not write, so the build refuses it where the developer sees it instead.
 */
export async function checkContent(
  entries: ContentEntry[],
  rootDir: string,
  media: ClientMediaConfig,
): Promise<string[]> {
  const checked = entries.map((entry) => {
    const { diagnostics, leaves } = checkEntry(entry.collection, {
      path: entry.file,
      data: entry.data,
      body: entry.body,
    });
    const locate = (leaf: ResolvableLeaf): Asset => ({
      leaf,
      location: mediaPath(leaf.value, media, entry.file),
    });
    // A markdown image is no schema leaf, but a page renders it all the same.
    // One outside the libraries (another host, `public/`) is not the CMS's to check.
    const images = (entry.body?.images ?? [])
      .map((url) => locate({ kind: "image", value: url, path: "body" }))
      .filter(({ location }) => location);
    const assets = [...leaves.filter(isAsset).map(locate), ...images].map((asset) => ({
      ...asset,
      problem: formProblem(asset, media),
    }));

    return { entry, diagnostics, assets };
  });
  const remote = await remoteFiles(
    checked.flatMap(({ assets }) =>
      assets.flatMap(({ location, problem }) => (problem === null && location) || []),
    ),
    media,
  );
  const exists = (location: MediaLocation): boolean => {
    const directory = mediaLibrary(media, location.library).directory;

    return directory != null
      ? isRegularFile(join(rootDir, directory, location.path))
      : remote.has(location.path);
  };

  return checked.flatMap(({ entry: { file, scope, body }, diagnostics, assets }) => {
    // A file collection holds many entries in one file, so its findings name the entry.
    const where = body ? file : `${file} (${scope})`;
    const missing = assets.flatMap(
      ({ leaf, location, problem }) =>
        problem ?? (location && !exists(location) ? [unresolvable(leaf, location, media)] : []),
    );

    return [...diagnostics, ...missing].map((d) => `${where}: ${formatDiagnostic(d)}`);
  });
}

const REMOTE_TIMEOUT_MS = 30_000;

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
    const response = await fetch(remoteMediaUrl(path, s3.publicUrl), {
      method: "HEAD",
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new Error(`${path}: HEAD failed: ${errorMessage(error)}`, { cause: error });
    });

    if (response.ok) found.add(path);
    else if (response.status !== 404) throw new Error(`${path}: HEAD ${response.status}`);
  });

  return found;
}

/** An asset reference and the library file it names, if any. */
interface Asset {
  leaf: ResolvableLeaf;
  location: MediaLocation | null;
}

/**
 * Why an asset reference cannot name a usable file, whatever the library holds,
 * or null when only its existence is left to check.
 */
function formProblem({ leaf, location }: Asset, media: ClientMediaConfig): Diagnostic[] | null {
  const { kind, value, repoOnly, path } = leaf;

  if (!location) return [diagnostic(`"${value}" does not address a media library.`, path)];

  if (location.library === "s3" && repoOnly) return [diagnostic(repoOnlyRefusal(value), path)];

  const valid =
    libraryPathError(location.path, mediaLibrary(media, location.library).extensions) === null &&
    (kind !== "image" ||
      ASTRO_IMAGE_FORMATS.some((format) => format === getFileExtension(location.path)));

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
