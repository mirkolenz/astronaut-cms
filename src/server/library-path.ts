import { sizeLimitError, type SizeLimits } from "@/shared/media";
import { libraryPathError } from "@/shared/validation";
import { HttpError } from "@/server/errors";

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

/** The refusal of a write that would replace a file it was not asked to. */
export const occupied = (path: string): HttpError =>
  new HttpError(
    `A file already exists at "${path}". Use a different name, or replace it deliberately.`,
    "occupied",
  );
