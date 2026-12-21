import { expect, it, vi } from "vitest";
import { optimizeImage } from "@/client/lib/image-utils";

it("keeps every side of a scaled image at least one pixel", async () => {
  const sizes: [number, number][] = [];

  vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 1, height: 4096, close() {} }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      private drawable = false;

      constructor(width: number, height: number) {
        sizes.push([width, height]);
      }

      getContext = () => {
        this.drawable = true;

        return { drawImage() {} };
      };

      // As Chrome does, which refuses a canvas without a context.
      convertToBlob = ({ type }: { type: string }) =>
        this.drawable
          ? Promise.resolve(new Blob(["x"], { type }))
          : Promise.reject(new DOMException("no rendering context", "InvalidStateError"));
    },
  );

  await optimizeImage(new File(["x"], "thin.png", { type: "image/png" }), {
    maxDimension: 1600,
    quality: 0.8,
  });

  expect(sizes.at(-1)).toEqual([1, 1600]);
});

it("keeps the original where a re-encode at its size and format is no smaller", async () => {
  vi.stubGlobal("createImageBitmap", () =>
    Promise.resolve({ width: 800, height: 600, close() {} }),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => ({ drawImage() {} });
      convertToBlob = ({ type }: { type: string }) =>
        Promise.resolve(new Blob(["x".repeat(20)], { type }));
    },
  );

  const original = new File(["x".repeat(10)], "photo.jpg", { type: "image/jpeg" });
  const optimized = await optimizeImage(original, {
    maxDimension: 2048,
    quality: 0.9,
  });

  expect(optimized).toBe(original);
});

it("scales an image in its own format where the browser cannot encode the configured one", async () => {
  vi.stubGlobal("createImageBitmap", () =>
    Promise.resolve({ width: 4000, height: 3000, close() {} }),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => ({ drawImage() {} });
      // Safari answers a WebP request with a PNG.
      convertToBlob = ({ type }: { type: string }) =>
        Promise.resolve(new Blob(["x"], { type: type === "image/webp" ? "image/png" : type }));
    },
  );

  const optimized = await optimizeImage(new File(["x"], "photo.jpg", { type: "image/jpeg" }), {
    maxDimension: 2048,
    format: "webp",
    quality: 0.8,
  });

  expect([optimized.name, optimized.type]).toEqual(["photo.jpg", "image/jpeg"]);
});

it("keeps an animation, of which a canvas would draw the first frame", async () => {
  vi.stubGlobal(
    "ImageDecoder",
    class {
      static isTypeSupported = () => Promise.resolve(true);
      tracks = { ready: Promise.resolve(), selectedTrack: { animated: true } };
      close() {}
    },
  );

  const original = new File(["x"], "spinner.webp", { type: "image/webp" });

  expect(await optimizeImage(original, { maxDimension: 16, quality: 0.8 })).toBe(original);
});
