import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import sharp from "sharp";
import { expect, it } from "vitest";
import { optimizeLibrary } from "@/cli/media-optimize";

it("scales an oversized image in place and leaves one within every limit alone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-optimize-"));
  const image = (width: number) =>
    sharp({ create: { width, height: 100, channels: 3, background: "#a33" } })
      .jpeg()
      .toBuffer();

  try {
    await writeFile(join(directory, "large.jpg"), await image(3000));
    await writeFile(join(directory, "small.jpg"), await image(300));

    const settings = {
      maxDimension: 2048,
      quality: 0.9,
    };
    await writeFile(join(directory, ".hidden.jpg"), await image(3000));

    const { images, failures } = await optimizeLibrary(directory, null, settings, false);

    expect(failures).toEqual([]);
    expect(images.map(({ path }) => path)).toEqual(["large.jpg"]);
    expect(await sharp(await readFile(join(directory, "large.jpg"))).metadata()).toMatchObject({
      width: 2048,
      format: "jpeg",
    });
  } finally {
    await rm(directory, { recursive: true });
  }
});
