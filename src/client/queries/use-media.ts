import { useEffect, useState } from "react";
import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import config from "@/client/lib/config";
import { mediaPath, type MediaLibraryId, type MediaLocation } from "@/shared/media";
import { weakMemo } from "@/shared/memo";
import { call } from "@/client/lib/api";
import { cmsKeys } from "@/client/lib/query-keys";
import { mediaUrl, uploadMedia } from "@/client/lib/media";
import { useEntryContext } from "@/client/lib/entry-context";
import type { MediaFile } from "@/shared/types";

/**
 * The reference scan. Derived from entries, not from the library, so it
 * deliberately sits outside the media key that every upload and delete
 * invalidates. The server remembers each entry's references by its contents,
 * so a scan reads only the entries that changed.
 */
export const referencesQuery = queryOptions({
  queryKey: cmsKeys.references,
  queryFn: () => call("getReferences", {}),
  staleTime: 5 * 60 * 1000,
});

export const mediaQuery = (library: MediaLibraryId) =>
  queryOptions({
    queryKey: cmsKeys.media(library),
    queryFn: () => call("listMedia", { library }),
  });

export function useMedia(library: MediaLibraryId) {
  return useQuery(mediaQuery(library));
}

// What a library write ages is stated once per operation in `lib/query-keys.ts`
// and applied by `call`; the upload is the one write that does not finish inside
// an operation, so `uploadMedia` invalidates for itself.

/**
 * What a restore could bring back. Empty for a repository library, whose
 * deletions git keeps, so the media view can ask without knowing which backend
 * it is talking to.
 */
export const trashQuery = (library: MediaLibraryId) =>
  queryOptions({
    queryKey: cmsKeys.trash(library),
    queryFn: () => call("listTrash", { library }),
  });

export function useTrash(library: MediaLibraryId) {
  return useQuery(trashQuery(library));
}

/**
 * Uploads files, each into its library, one after another, since each lands as a write
 * of its own, resolving with those that failed. `overwrite` allows replacing files at their paths.
 */
export function useUploadMedia() {
  return useMutation({
    mutationFn: async ({
      writes,
      overwrite,
    }: {
      writes: readonly (MediaLocation & { file: File })[];
      overwrite: boolean;
    }) => {
      const failures: { path: string; error: unknown }[] = [];

      for (const { library, path, file } of writes) {
        try {
          await uploadMedia({ library, path }, file, overwrite);
        } catch (error) {
          failures.push({ path, error });
        }
      }

      return failures;
    },
  });
}

const SETTLE_DELAY = 400;

/** Waits for typing to stop, since every distinct value would load a new image. */
function useSettled<T>(value: T): T {
  const [settled, setSettled] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), SETTLE_DELAY);

    return () => clearTimeout(timer);
  }, [value]);

  return settled;
}

/**
 * The URL for an asset reference as content stores it, resolved against the
 * entry it is written in, the same base entry validation and the render-time
 * resolver use, so the preview shows exactly what the site will.
 *
 * The reference is an editable text field, so it settles first: every keystroke
 * would otherwise start an image load for a prefix of the path being typed.
 */
export function useAssetUrl(ref: string | undefined): string | undefined {
  const entryFile = useEntryContext();
  const settled = useSettled(ref);
  const location = settled ? mediaPath(settled, config.media, entryFile) : null;
  const { data: files } = useQuery({
    ...mediaQuery(location?.library ?? "repo"),
    enabled: location != null,
  });

  const file = location && files && byPath(files).get(location.path);

  return file ? mediaUrl(location.library, file) : undefined;
}

/** Each listing by path, built once per fetched listing however many references look it up. */
const byPath = weakMemo((files: MediaFile[]) => new Map(files.map((file) => [file.path, file])));
