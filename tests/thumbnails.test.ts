import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "pathe";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { createThumbnails } from "@/integration/thumbnails";
import { blobSha } from "@/server/digest";
import { formatPointer } from "@/server/lfs";
import { thumbnailPath } from "@/shared/media";
import { lfsObject } from "@tests/fixtures/lfs";
import { repoMedia } from "@tests/fixtures/media";
import { project } from "@tests/fixtures/project";

it("finds each thumbnail by any version a listing may give its image, and skips a broken one", async () => {
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h9v9z"/></svg>';
  const root = project({
    ".gitattributes": "*.jpg filter=lfs",
    "src/assets/icon.svg": icon,
    "src/assets/broken.png": "no image",
    "src/assets/.hidden.svg": icon.replace("24", "25"),
  });
  const photo = await sharp({
    create: { width: 2000, height: 1000, channels: 3, background: "#a33" },
  })
    .jpeg()
    .toBuffer();
  await writeFile(join(root, "src/assets/photo.jpg"), photo);

  const cache = join(root, "cache");
  const warn = vi.fn<(message: string) => void>();
  const create = () => createThumbnails(root, repoMedia().repo, cache, { warn });
  const pointer = formatPointer(lfsObject(photo));
  // A photo from before the rule is listed by its own blob id.
  const names = new Map([
    [blobSha(icon), blobSha(icon)],
    [blobSha(photo), blobSha(photo)],
    [blobSha(pointer), blobSha(photo)],
  ]);
  const sizeOf = async (name: string) => {
    const { width, height } = await sharp(
      await readFile(join(cache, thumbnailPath(name))),
    ).metadata();

    return [width, height];
  };

  expect(await create()).toEqual(names);
  expect(await sizeOf(blobSha(icon))).toEqual([512, 512]);
  expect(await sizeOf(blobSha(photo))).toEqual([512, 256]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("src/assets/broken.png"));

  // A second build takes them from the cache.
  await writeFile(join(cache, thumbnailPath(blobSha(icon))), "cached");
  expect(await create()).toEqual(names);
  expect(await readFile(join(cache, thumbnailPath(blobSha(icon))), "utf8")).toBe("cached");
  expect(await readdir(join(cache, "thumbnails"))).toHaveLength(2);
});
