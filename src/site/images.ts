import type { ImageMetadata } from "astro";
import images from "virtual:astronaut-cms/images";
import { assetResolver } from "@/site/resolve";

/** The integration declares whether this site has an object store. */
export interface MediaRegistry {}

export type ResolvedImage = MediaRegistry extends { s3: false }
  ? ImageMetadata
  : ImageMetadata | string;

const loadImage = assetResolver("image", images);

/** Pass imported images through. A relative path needs the referencing entry's filePath as base. */
export async function resolveImage(
  src: string | ImageMetadata,
  base?: string,
): Promise<ResolvedImage> {
  // Only sites with an object store can receive a URL.
  return typeof src === "string" ? ((await loadImage(src, base)) as ResolvedImage) : src;
}
