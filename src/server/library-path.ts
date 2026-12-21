import { sizeLimitError, type SizeLimits } from "@/shared/media";
import { libraryPathError } from "@/shared/validation";
import { ensureOk, HttpError } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import type { MediaContent } from "@/server/storage/types";

/** Admit a path to a media library before reading or writing it. */
export function assertLibraryPath(path: string, extensions: readonly string[] | null): void {
  const error = libraryPathError(path, extensions);

  if (error) throw new HttpError(error, "invalid");
}

/** Admit a file of `size` bytes to a media library before any of it is read. */
export function assertSize(size: number, limits: SizeLimits): void {
  const error = sizeLimitError(size, limits);

  if (error) throw new HttpError(error, "tooLarge");
}

/** The bytes of a file a backend answers with, as they stream. */
export async function mediaStream(content: MediaContent): Promise<ReadableStream<Uint8Array>> {
  const { body } =
    "download" in content
      ? await ensureOk(await upstreamFetch(content.download), "Download")
      : new Response(content.body);

  return body ?? new Blob().stream();
}

/** The refusal of a write that would replace a file it was not asked to. */
export const occupied = (path: string): HttpError =>
  new HttpError(
    `A file already exists at "${path}". Use a different name, or replace it deliberately.`,
    "occupied",
  );
