import {
  describeMediaRef,
  mediaLibrary,
  mediaPath,
  repoOnlyRefusal,
  type ClientMediaConfig,
  type MediaLocation,
  type MediaRefConfig,
} from "@/shared/media";
import { diagnostic, type Diagnostic } from "@/shared/diagnostics";
import { libraryPathError, unsupportedAssetName } from "@/shared/validation";
import { isImagePath } from "@/shared/image-formats";
import { isAsset, type ResolvableLeaf } from "@/shared/resolvable-leaves";

/** Where a markdown image is, which no field or prop holds. */
export const MARKDOWN_IMAGE = "markdown image";

/** An asset an entry declares, and the library file it names, null where it addresses none. */
interface DeclaredAsset {
  leaf: ResolvableLeaf;
  location: MediaLocation | null;
}

type CheckedAsset =
  | { leaf: ResolvableLeaf; location: MediaLocation; problem?: never }
  | { problem: Diagnostic };

/**
 * The assets an entry declares: every asset leaf of its data and body, and every markdown image
 * under a library. `base` is the entry's file, which a relative reference is written in.
 */
export function declaredAssets(
  leaves: readonly ResolvableLeaf[],
  images: readonly string[],
  media: MediaRefConfig,
  base: string,
): DeclaredAsset[] {
  const locate = (leaf: ResolvableLeaf): DeclaredAsset => ({
    leaf,
    location: mediaPath(leaf.value, media, base),
  });

  return [
    ...leaves.filter(isAsset).map(locate),
    ...images
      .map((value) => locate({ kind: "image", value, path: [MARKDOWN_IMAGE], body: true }))
      .filter(({ location }) => location),
  ];
}

export function checkedAssets(
  leaves: readonly ResolvableLeaf[],
  images: readonly string[],
  media: ClientMediaConfig,
  base: string,
): CheckedAsset[] {
  return declaredAssets(leaves, images, media, base).map((asset) => checkAsset(asset, media));
}

/** A usable path whose existence is still to be checked, or a diagnostic. */
function checkAsset({ leaf, location }: DeclaredAsset, media: ClientMediaConfig): CheckedAsset {
  const { kind, value, repoOnly } = leaf;

  if (!location) {
    return {
      problem: diagnostic(
        `"${value}" is not in the media library. Select a file there, or write ${describeMediaRef(media)}.`,
        leaf,
      ),
    };
  }

  if (location.library === "s3" && repoOnly)
    return { problem: diagnostic(repoOnlyRefusal(value), leaf) };

  const error = libraryPathError(location.path, mediaLibrary(media, location.library).extensions);

  if (error) return { problem: diagnostic(error, leaf) };

  if (location.library === "repo" && unsupportedAssetName(location.path)) {
    return {
      problem: diagnostic(
        `"${value}" has # or ? in its name. Rename the file before using it.`,
        leaf,
      ),
    };
  }

  if (kind === "image" && !isImagePath(location.path)) {
    return {
      problem: diagnostic(
        `"${value}" cannot be resolved as an image. Use a supported image format.`,
        leaf,
      ),
    };
  }

  return { leaf, location };
}

/** A reference the build cannot resolve, naming where it was looked for. */
export function unresolvable(
  leaf: ResolvableLeaf,
  location: MediaLocation,
  media: ClientMediaConfig,
): Diagnostic {
  const { kind, value } = leaf;
  const directory = mediaLibrary(media, location.library).directory;
  const where =
    location.library === "repo"
      ? `the media directory ("${media.repo.directory}")`
      : directory != null
        ? `the object store's dev directory ("${directory}"). Fetch it with "astronaut-cms media pull"`
        : `the object store. Upload it with "astronaut-cms media push"`;
  const article = kind === "image" ? "an image" : "a file";

  return diagnostic(`"${value}" cannot be resolved as ${article} in ${where}.`, leaf);
}
