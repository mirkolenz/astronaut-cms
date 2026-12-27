/**
 * Small previews of the repository library's images, deployed with the admin,
 * which would otherwise ask the Git host for every original it shows.
 */
import { hash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AstroIntegrationLogger } from "astro";
import { extname, join, relative } from "pathe";
import type { Plugin } from "vite";
import { globFiles } from "@/integration/glob-files";
import { lfsTracked } from "@/integration/lfs-objects";
import { loadSharp } from "@/integration/load-sharp";
import { blobSha } from "@/server/digest";
import { formatPointer } from "@/server/lfs";
import { attemptAll } from "@/server/parallel";
import { writeAtomic } from "@/server/storage/files";
import { isImagePath } from "@/shared/image-formats";
import { isLibraryFile, thumbnailPath, type ClientMediaConfig } from "@/shared/media";
import { inParallel } from "@/shared/parallel";

/** The longest edge, enough for the largest tile on a high density screen. */
const MAX_EDGE = 512;

/** The first frame of the image, an SVG drawn at the size of the preview. */
async function render(bytes: Uint8Array, isSvg: boolean): Promise<Uint8Array> {
  const sharp = await loadSharp();

  return sharp(bytes, { failOn: "none" })
    .autoOrient()
    .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: !isSvg })
    .webp()
    .toBuffer();
}

/**
 * Creates the thumbnails `cacheDir` lacks and answers with the name of each by the versions a listing may give its image.
 * It is named by the blob id of the image, which is the version too, unless Git LFS committed a pointer in its place.
 */
export async function createThumbnails(
  rootDir: string,
  { directory, extensions }: ClientMediaConfig["repo"],
  cacheDir: string,
  logger: Pick<AstroIntegrationLogger, "warn">,
): Promise<Map<string, string>> {
  const library = join(rootDir, directory);
  const images = globFiles(library)
    .filter((path) => isImagePath(path) && isLibraryFile(relative(library, path), extensions))
    .map((path) => relative(rootDir, path));
  const tracked = await lfsTracked(rootDir);
  const thumbnails = new Map<string, string>();
  const failures = await attemptAll(images, async (path) => {
    const bytes = await readFile(join(rootDir, path));
    const name = blobSha(bytes);
    const target = join(cacheDir, thumbnailPath(name));

    if (!existsSync(target)) {
      await writeAtomic(target, await render(bytes, extname(path).toLowerCase() === ".svg"));
    }

    thumbnails.set(name, name);

    // Only the commit knows whether a tracked image is a pointer, as one older than its rule is not.
    if (tracked?.(path)) {
      const pointer = formatPointer({ oid: hash("sha256", bytes), size: bytes.length });

      thumbnails.set(blobSha(pointer), name);
    }
  });

  if (failures.length > 0) {
    logger.warn(
      `${failures.length} images got no thumbnail, so the admin loads their originals. The first is ${failures[0]}`,
    );
  }

  return thumbnails;
}

/** Deploys the thumbnails called `names` below `mountPoint`. */
export function thumbnailsPlugin(
  cacheDir: string,
  names: ReadonlySet<string>,
  mountPoint: string,
): Plugin {
  return {
    name: "astronaut-cms:thumbnails",
    applyToEnvironment: ({ name }) => name === "client",

    async generateBundle() {
      await inParallel([...names], async (name) => {
        const path = thumbnailPath(name);

        this.emitFile({
          type: "asset",
          fileName: relative("/", join("/", mountPoint, path)),
          source: await readFile(join(cacheDir, path)),
        });
      });
    },
  };
}
