/**
 * How `optimizeImages` reshapes an image, whatever encodes it: the browser's canvas on upload,
 * sharp in `astronaut-cms media optimize`.
 */
import type { ResolvedImageOptimization } from "@/integration/types";
import type { ImageOutputFormat } from "@/integration/config-schema";
import type { AstroImageFormat } from "@/shared/image-formats";

/** The formats `optimizeImages` re-encodes, by extension, each with the format it is encoded in. */
export const OPTIMIZABLE_FORMATS = {
  jpg: "jpeg",
  jpeg: "jpeg",
  png: "png",
  webp: "webp",
  avif: "avif",
} as const satisfies Partial<Record<AstroImageFormat, ImageOutputFormat>>;

export type OptimizableExtension = keyof typeof OPTIMIZABLE_FORMATS;

export function isOptimizableExtension(ext: string): ext is OptimizableExtension {
  return Object.hasOwn(OPTIMIZABLE_FORMATS, ext);
}

/**
 * The share a re-encode that neither scales nor converts an image must save to replace it.
 * Re-encoding at the same quality still shaves a little off, so without it every pass would cost detail.
 */
const MIN_SAVING = 0.1;

export interface Dimensions {
  width: number;
  height: number;
}

/** The size that fits the limits, aspect ratio intact and never enlarged. */
function scaledDimensions(
  { width, height }: Dimensions,
  { maxDimension }: Pick<ResolvedImageOptimization, "maxDimension">,
): Dimensions {
  const ratio = Math.min(maxDimension / Math.max(width, height), 1);

  // An extreme aspect ratio would round one side to nothing, which cannot be encoded.
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/** The size to encode an image at, and whether that reshapes it: resizes it or, by `converting`, changes its format. */
export function encodingPlan(
  image: Dimensions,
  converting: boolean,
  settings: ResolvedImageOptimization,
): { size: Dimensions; reshaped: boolean } {
  const size = scaledDimensions(image, settings);

  return {
    size,
    reshaped: converting || size.width !== image.width || size.height !== image.height,
  };
}

/**
 * Whether a re-encode replaces the original: always where it is reshaped,
 * otherwise only where it is clearly smaller, so an image compressed well already stays as it is.
 */
export function keepsEncoding(
  encodedSize: number,
  originalSize: number,
  reshaped: boolean,
): boolean {
  return reshaped || encodedSize <= originalSize * (1 - MIN_SAVING);
}
