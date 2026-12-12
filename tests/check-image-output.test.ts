import { join } from "pathe";
import { expect, it } from "vitest";
import { checkImageOutput } from "@/integration/check-image-output";
import { project } from "@tests/fixtures/project";

it("detects renamed originals by content, ignoring equal sizes and non-image sources", async () => {
  const root = project({
    "media/photos/a.JPG": "photo",
    "media/film.mp4": "film",
    "good/a.webp": "other",
    "good/film.mp4": "film",
    "bad/assets/changed-name.jpg": "photo",
  });
  const media = join(root, "media");

  await checkImageOutput(media, join(root, "good"));
  await expect(checkImageOutput(media, join(root, "bad"))).rejects.toThrow(
    "photos/a.JPG -> assets/changed-name.jpg",
  );
});
