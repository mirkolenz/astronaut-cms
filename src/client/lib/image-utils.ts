import { extname } from "pathe";
import { mediaContentType, splitExtension } from "@/shared/media";
import type { ImageOutputFormat } from "@/integration/config-schema";
import type { ResolvedImageOptimization } from "@/integration/types";
import {
  OPTIMIZABLE_FORMATS,
  encodingPlan,
  isOptimizableExtension,
  keepsEncoding,
  type OptimizableExtension,
} from "@/shared/image-optimization";

// Content types come from the library's own table rather than a second one here, so the two can never disagree.
const mimeType = (ext: OptimizableExtension): string => mediaContentType(`.${ext}`);

/** The optimizable formats by content type, `jpeg` for both of its extensions. */
const FORMAT_OF_TYPE = new Map(
  Object.keys(OPTIMIZABLE_FORMATS)
    .filter(isOptimizableExtension)
    .map((ext) => [mimeType(ext), ext] as const),
);

/**
 * The format a file is in as the browser declares it, by its name only where it
 * declares none, so a `.jfif` JPEG or a pasted image without a name counts too.
 */
function sourceFormat(file: File): OptimizableExtension | undefined {
  if (file.type) return FORMAT_OF_TYPE.get(file.type);

  const ext = extname(file.name).slice(1).toLowerCase();

  return isOptimizableExtension(ext) ? ext : undefined;
}

/** Encodes a pixel, with a context since Chrome refuses to encode a canvas without one. */
function probeEncoding(type: string): Promise<boolean> {
  const canvas = new OffscreenCanvas(1, 1);

  canvas.getContext("2d");

  return canvas.convertToBlob({ type }).then(
    (blob) => blob.type === type,
    () => false,
  );
}

/** Whether a type's encoding was probed, and with what result. */
const encodable = new Map<string, Promise<boolean>>();

/** Whether this browser's canvas encodes `type`, which Safari does for neither WebP nor AVIF. */
function canEncode(type: string): Promise<boolean> {
  const probe = encodable.get(type) ?? probeEncoding(type);

  encodable.set(type, probe);

  return probe;
}

/** Whether an image has several frames, of which a canvas would keep the first. False where the browser cannot tell. */
async function isAnimated(file: File, type: string): Promise<boolean> {
  if (!("ImageDecoder" in globalThis) || !(await ImageDecoder.isTypeSupported(type))) return false;

  const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type });

  try {
    await decoder.tracks.ready;

    return decoder.tracks.selectedTrack?.animated ?? false;
  } finally {
    decoder.close();
  }
}

/**
 * Optimizes an image by resizing, converting and compressing it, as the library's `optimizeImages` says.
 * With optimization disabled, for non-optimizable and animated files and where a re-encode saves too little,
 * the file is returned as-is. A `format` the browser cannot encode gives way to the image's own,
 * and an image whose own format it cannot encode either (a WebP original in Safari) is returned as-is.
 */
export async function optimizeImage(
  file: File,
  settings: ResolvedImageOptimization | null,
): Promise<File> {
  if (!settings) return file;

  const source = sourceFormat(file);

  if (!source || (await isAnimated(file, mimeType(source)))) return file;

  const img = await createImageBitmap(file).catch((cause: unknown) => {
    throw new Error(`Failed to load image: ${file.name}`, { cause });
  });

  try {
    const wanted =
      settings.format && mimeType(settings.format) !== mimeType(source)
        ? settings.format
        : undefined;
    const format = wanted && (await canEncode(mimeType(wanted))) ? wanted : undefined;
    const { size, reshaped } = encodingPlan(img, format !== undefined, settings);
    const target = mimeType(format ?? source);

    if (!(await canEncode(target))) return file;

    const canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext("2d")!;
    // The default "low" is bilinear, which aliases fine detail when scaling down by more than half.
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, size.width, size.height);

    const name = format ? withExtension(file.name, format) : file.name;
    // Canvas ignores `quality` for PNG.
    const blob = await canvas.convertToBlob({ type: target, quality: settings.quality });

    return keepsEncoding(blob.size, file.size, reshaped)
      ? new File([blob], name, { type: target, lastModified: file.lastModified })
      : file;
  } finally {
    img.close();
  }
}

function withExtension(fileName: string, format: ImageOutputFormat): string {
  const [stem] = splitExtension(fileName);

  return `${stem}.${format === "jpeg" ? "jpg" : format}`;
}
