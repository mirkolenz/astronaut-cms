import { mediaPath, type MediaLocation, type MediaRefConfig } from "@/shared/media";
import { isAsset, type ResolvableLeaf } from "@/shared/resolvable-leaves";

/** An asset an entry declares, and the library file it names, null where it addresses none. */
export interface DeclaredAsset {
  leaf: ResolvableLeaf;
  location: MediaLocation | null;
}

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
      .map((value) => locate({ kind: "image", value, path: ["markdown image"] }))
      .filter(({ location }) => location),
  ];
}
