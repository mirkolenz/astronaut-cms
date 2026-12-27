import { join } from "pathe";
import { expect, it } from "vitest";
import { checkImageOutput } from "@/integration/check-image-output";
import { project } from "@tests/fixtures/project";

it("detects renamed originals by content, ignoring equal sizes, thumbnails and non-image sources", async () => {
  const root = project({
    "media/photos/a.JPG": "photo",
    "media/film.mp4": "film",
    "good/a.webp": "other",
    "good/film.mp4": "film",
    "good/cms/thumbnails/a.webp": "photo",
    "bad/assets/changed-name.jpg": "photo",
  });
  const media = join(root, "media");

  const check = (output: string) =>
    checkImageOutput(media, join(root, output), join(root, output, "cms/thumbnails"));

  await check("good");
  await expect(checkImageOutput(media, join(root, "good"))).rejects.toThrow(
    "cms/thumbnails/a.webp",
  );
  await expect(check("bad")).rejects.toThrow("photos/a.JPG -> assets/changed-name.jpg");
});
