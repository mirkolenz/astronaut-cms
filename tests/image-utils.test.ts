import { expect, it, vi } from "vitest";
import { optimizeImage } from "@/client/lib/image-utils";

it("keeps every side of a scaled image at least one pixel", async () => {
  const sizes: [number, number][] = [];

  vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 1, height: 4096, close() {} }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(width: number, height: number) {
        sizes.push([width, height]);
      }

      getContext = () => ({ drawImage() {} });
      convertToBlob = ({ type }: { type: string }) => Promise.resolve(new Blob(["x"], { type }));
    },
  );

  await optimizeImage(new File(["x"], "thin.png", { type: "image/png" }), {
    maxWidth: 1600,
    maxHeight: 1600,
    maxFileSize: 1024,
    quality: 0.8,
    minQuality: 0.5,
  });

  expect(sizes).toEqual([[1, 1600]]);
});
