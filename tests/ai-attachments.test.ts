import { expect, it, vi } from "vitest";
import config from "@/client/lib/config";
import { prepareMessage } from "@/client/lib/ai/attachments";
import { uploadMedia } from "@/client/lib/media";
import type { CmsClientConfig } from "@/integration/types";
import type { MediaLocation } from "@/shared/media";

vi.mock("@/client/lib/ai/workers/docx?worker&url", () => ({ default: "" }));
vi.mock("@/client/lib/ai/workers/pdf?worker&url", () => ({ default: "" }));
vi.mock("@/client/queries/use-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/client/queries/use-media")>()),
  mediaQuery: () => ({ queryKey: ["media"], queryFn: () => [] }),
}));
vi.mock("@/client/lib/media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/client/lib/media")>()),
  uploadPath: ({ path }: { path: string }) => Promise.resolve(path),
  uploadMedia: vi.fn((location: MediaLocation) => Promise.resolve(location)),
}));

vi.mock("@/client/lib/ai/history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/client/lib/ai/history")>()),
  requestBudget: () => 1e7,
}));

Object.assign(config, {
  media: {
    repo: { directory: "src/assets", extensions: null, maxFileSize: 1e7, imageOptimization: null },
  },
} as unknown as CmsClientConfig);

it("saves an attachment named with a # or ? to the library", async () => {
  vi.stubGlobal("createImageBitmap", () => Promise.resolve({ width: 8, height: 8, close() {} }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => ({ drawImage() {} });
      convertToBlob = ({ type }: { type: string }) => Promise.resolve(new Blob(["xx"], { type }));
    },
  );

  const file = new File(["x"], "Logo #2?.png", { type: "image/png" });
  const parts = await prepareMessage("", [{ id: "1", file, save: true }]);

  expect(vi.mocked(uploadMedia).mock.calls[0]?.[0]).toEqual({
    library: "repo",
    path: "Logo -2-.png",
  });
  expect(parts.at(-1)).toMatchObject({ type: "data-savedMedia" });
});
