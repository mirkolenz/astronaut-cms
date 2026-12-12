import { useCallback, useEffect, useState } from "react";
import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import config from "@/client/lib/config";
import { mediaPath, type MediaLibraryId, type MediaLocation } from "@/shared/media";
import { call } from "@/client/lib/api";
import { cmsKeys } from "@/client/lib/query-keys";
import { queryClient } from "@/client/lib/query-client";
import { mediaUrl, uploadMedia } from "@/client/lib/media";
import { useEntryContext } from "@/client/lib/entry-context";
import type { MediaFile } from "@/shared/types";

/**
 * The reference scan. Derived from entries, not from the library, so it
 * deliberately sits outside the media key that every upload and delete
 * invalidates, and it reads every entry, so nothing fetches it eagerly.
 */
const referencesQuery = queryOptions({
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

/** Uploads a file. `overwrite` is what allows it to replace one already at its path. */
export function useUploadMedia() {
  return useMutation({
    mutationFn: ({
      file,
      overwrite,
      ...location
    }: MediaLocation & { file: File; overwrite?: boolean }) =>
      uploadMedia(location, file, overwrite),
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

  if (!location || !files) return undefined;

  return listedUrl(files, location);
}

/**
 * {@link useAssetUrl} for a caller that asks outside rendering, such as the
 * MDX editor's image preview. Undefined for anything but a file a library lists.
 */
export function useAssetResolver(): (ref: string) => Promise<string | undefined> {
  const entryFile = useEntryContext();

  return useCallback(
    async (ref) => {
      const location = mediaPath(ref, config.media, entryFile);

      if (!location) return undefined;

      return listedUrl(await queryClient.fetchQuery(mediaQuery(location.library)), location);
    },
    [entryFile],
  );
}

/** Each listing by path, built once per fetched listing however many references look it up. */
const byPath = new WeakMap<MediaFile[], Map<string, MediaFile>>();

/** The URL of a library file as its listing names it, undefined for a file it does not have. */
function listedUrl(files: MediaFile[], { library, path }: MediaLocation): string | undefined {
  let index = byPath.get(files);

  if (!index) {
    index = new Map(files.map((file) => [file.path, file]));
    byPath.set(files, index);
  }

  const file = index.get(path);

  return file && mediaUrl(library, file);
}

/**
 * The reference index, and the one thing every caller needs to know about it:
 * whether it has been asked for yet. A disabled query reports `isPending`, so
 * "not scanned" and "scanning" are told apart here rather than at each use.
 */
export function useReferenceIndex() {
  const [requested, setRequested] = useState(false);
  const { data, isFetching, error, refetch } = useQuery({
    ...referencesQuery,
    enabled: requested,
  });

  return {
    index: data,
    /** A scan is in flight, which is what the trigger and the empty state react to. */
    scanning: isFetching,
    /** Nothing can be said about references yet, whether or not a scan is running. */
    pending: isFetching || data == null,
    error,
    /** Always rescans, joining a scan already in flight rather than restarting it. */
    scan: () => {
      setRequested(true);
      void refetch({ cancelRefetch: false });
    },
  };
}
