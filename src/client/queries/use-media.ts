import { useEffect, useState } from "react";
import {
  queryOptions,
  useMutation,
  useQueries,
  useQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import { config } from "@/client/lib/config";
import {
  isTransactionalMedia,
  mediaPath,
  withSizes,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import { weakMemo } from "@/shared/memo";
import { chunked } from "@/shared/parallel";
import { DETAIL_BATCH } from "@/shared/operations";
import {
  readReferences,
  replaceMedia,
  trashUnused,
  type ScanProgress,
} from "@/shared/reference-scan";
import { toolContext } from "@/client/lib/tool-context";
import { call } from "@/client/lib/api";
import { cmsKeys, invalidateMedia } from "@/client/lib/query-keys";
import { uploadMedia } from "@/client/lib/media";
import { useEntryContext } from "@/client/lib/entry-context";
import type { MediaFile } from "@/shared/types";

/** The reference scan, derived from entries and so outside the media key every upload and delete invalidates. */
export const referencesQuery = (onProgress: (progress?: ScanProgress) => void) =>
  queryOptions({
    queryKey: cmsKeys.references,
    queryFn: () => {
      onProgress(undefined);

      return readReferences(toolContext, undefined, { onProgress });
    },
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

const sizesByPath = (
  results: UseQueryResult<MediaFile[]>[],
): ReadonlyMap<string, number | undefined> =>
  new Map(
    results.flatMap(({ data }) => data?.map(({ path, size }) => [path, size] as const) ?? []),
  );

/**
 * The sizes of the `shown` files the listing names without one. They are asked for a batch of the
 * whole listing at a time, so filtering the view keeps each batch's query.
 */
export function useMediaSizes(
  library: MediaLibraryId,
  files: readonly MediaFile[],
  shown: readonly MediaFile[],
) {
  const wanted = new Set(shown.filter((file) => file.size === undefined));
  const batches = chunked(files, DETAIL_BATCH).filter((batch) =>
    batch.some((file) => wanted.has(file)),
  );

  return useQueries({
    queries: batches.map((batch) => ({
      queryKey: cmsKeys.mediaSizes(library, batch),
      queryFn: () => withSizes(call, library, batch),
      staleTime: Infinity,
    })),
    combine: sizesByPath,
  });
}

/** What a restore could bring back, asked of an object-store library alone, a repository keeping its deletions in git. */
export const trashQuery = (library: MediaLibraryId) =>
  queryOptions({
    queryKey: cmsKeys.trash(library),
    queryFn: () => call("listTrash", { library }),
  });

export function useTrash(library: MediaLibraryId) {
  return useQuery(trashQuery(library));
}

/**
 * Uploads a batch one file after another, since each lands as a write of its own. An upload does not
 * finish inside an operation, so it ages every library here, once per batch and however it ends.
 */
export async function uploadBatch<T extends MediaLocation>(
  writes: readonly T[],
  upload: (write: T) => Promise<void>,
): Promise<void> {
  try {
    for (const write of writes) await upload(write);
  } finally {
    for (const library of new Set(writes.map((write) => write.library))) invalidateMedia(library);
  }
}

/**
 * Uploads files, each into its library, resolving with where they landed and those that failed. `overwrite` allows
 * replacing files of a repository library at their paths. An object-store file is written once,
 * so its replacement lands beside it and the draft's references follow.
 */
export function useUploadMedia() {
  return useMutation({
    mutationFn: async ({
      writes,
      overwrite,
    }: {
      writes: readonly (MediaLocation & { file: File; replacing?: boolean })[];
      overwrite: boolean;
    }) => {
      const uploaded: MediaLocation[] = [];
      const failures: { path: string; error: unknown }[] = [];

      await uploadBatch(writes, async ({ library, path, file, replacing }) => {
        try {
          const stored = await uploadMedia({ library, path }, file, overwrite);

          if (replacing && !isTransactionalMedia(library)) {
            await replaceMedia(toolContext, { library, from: path, to: stored.path });
          }

          uploaded.push(stored);
        } catch (error) {
          failures.push({ path, error });
        }
      });

      return { uploaded, failures };
    },
  });
}

/** Trashes those of an object store's `paths` no content mentions, answering with how many. */
export function useTrashUnused() {
  return useMutation({
    mutationFn: ({ library, paths }: { library: MediaLibraryId; paths: string[] }) =>
      trashUnused(toolContext, library, paths),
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
 * The file an asset reference as content stores it names, resolved against the entry it is written in,
 * as validation and the site do. It settles first, as typing would load an image per keystroke.
 */
export function useAsset(
  ref: string | undefined,
): { library: MediaLibraryId; file: MediaFile } | undefined {
  const entryFile = useEntryContext();
  const settled = useSettled(ref);
  const location = settled ? mediaPath(settled, config.media, entryFile) : null;
  const { data: files } = useQuery({
    ...mediaQuery(location?.library ?? "repo"),
    enabled: location != null,
  });

  const file = location && files && byPath(files).get(location.path);

  return file ? { library: location.library, file } : undefined;
}

/** Each listing by path, built once per fetched listing however many references look it up. */
const byPath = weakMemo((files: MediaFile[]) => new Map(files.map((file) => [file.path, file])));
