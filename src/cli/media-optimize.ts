/**
 * `astronaut-cms media optimize`: re-encodes the repository library's images in place, as an upload
 * through the admin would have, with sharp standing in for the browser's canvas. Names and formats stay,
 * so every reference keeps working. An object store's files are written once, so it is left alone.
 */
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "pathe";
import type Sharp from "sharp";
import type { ResolvedImageOptimization } from "@/integration/types";
import type { ImageOutputFormat } from "@/integration/config-schema";
import {
  OPTIMIZABLE_FORMATS,
  encodingPlan,
  isOptimizableExtension,
  keepsEncoding,
} from "@/shared/image-optimization";
import { isLibraryFile } from "@/shared/media";
import { listFiles, writeAtomic } from "@/server/storage/files";
import { attemptAll } from "@/server/parallel";

export interface OptimizedImage {
  path: string;
  before: number;
  after: number;
}

/** sharp, an optional peer dependency that only this command needs, and astro installs by default. */
async function loadSharp(): Promise<typeof Sharp> {
  try {
    return (await import("sharp")).default;
  } catch (cause) {
    throw new Error("media optimize needs sharp, add it to the project's dependencies.", { cause });
  }
}

/** The format an image is re-encoded in, by its extension, none for a file that is not optimized. */
function formatOf(path: string): ImageOutputFormat | undefined {
  const ext = extname(path).slice(1).toLowerCase();

  return isOptimizableExtension(ext) ? OPTIMIZABLE_FORMATS[ext] : undefined;
}

/** Whether a PNG is animated, which sharp does not report: an `acTL` chunk precedes its first `IDAT`. */
function isAnimatedPng(bytes: Buffer): boolean {
  for (let at = 8; at + 8 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    const type = bytes.toString("latin1", at + 4, at + 8);

    if (type === "acTL") return true;

    if (type === "IDAT") break;
  }

  return false;
}

/** The re-encoded bytes of the image at `file`, or null where `optimizeImages` keeps it as it is. */
async function optimized(
  sharp: typeof Sharp,
  file: string,
  fileSize: number,
  format: ImageOutputFormat,
  settings: ResolvedImageOptimization,
): Promise<Buffer | null> {
  // Only the header is read here, the whole file only for an image that is re-encoded.
  const metadata = await sharp(file).metadata();

  // A canvas would keep only the first frame of an animation.
  if ((metadata.pages ?? 1) > 1) return null;

  if (format === "png" && isAnimatedPng(await readFile(file))) return null;

  const { size, reshaped } = encodingPlan(metadata.autoOrient, false, settings);
  const bytes = await sharp(file)
    .autoOrient()
    .resize(size.width, size.height)
    // A PNG quality would make sharp quantize it, which a canvas never does.
    .toFormat(
      format,
      format === "png" ? {} : { quality: Math.max(1, Math.round(settings.quality * 100)) },
    )
    .toBuffer();

  return keepsEncoding(bytes.length, fileSize, reshaped) ? bytes : null;
}

/**
 * Re-encodes every image below `directory` that `settings` would have reshaped on upload, unless `dryRun`.
 * Answers with each one changed and the paths that failed.
 */
export async function optimizeLibrary(
  directory: string,
  extensions: readonly string[] | null,
  settings: ResolvedImageOptimization,
  dryRun: boolean,
): Promise<{ images: OptimizedImage[]; failures: string[] }> {
  const sharp = await loadSharp();
  const images: OptimizedImage[] = [];
  const paths = (await listFiles(directory)).filter((path) => isLibraryFile(path, extensions));
  const failures = await attemptAll(paths, async (path) => {
    const format = formatOf(path);

    if (!format) return;

    const file = join(directory, path);
    const before = (await stat(file)).size;
    const output = await optimized(sharp, file, before, format, settings);

    if (!output) return;

    if (!dryRun) await writeAtomic(file, output);

    images.push({ path, before, after: output.length });
  });

  return { images: images.toSorted((a, b) => a.path.localeCompare(b.path)), failures };
}
