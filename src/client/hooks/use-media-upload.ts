import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { basename, extname, join } from "pathe";
import { mediaQuery, useUploadMedia } from "@/client/queries/use-media";
import { config } from "@/client/lib/config";
import { optimizeImage } from "@/client/lib/image-utils";
import { pickFiles, takenPaths, uploadPath } from "@/client/lib/media";
import { queryClient } from "@/client/lib/query-client";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { useWriteError } from "@/client/hooks/use-write-error";
import { toastError } from "@/client/components/toast";
import {
  isTransactionalMedia,
  mediaContentType,
  mediaLibrary,
  repoAssetName,
  uniqueMediaPath,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import { errorMessage } from "@/shared/errors";
import { inParallel } from "@/shared/parallel";

export type UploadStatus = "idle" | "preparing" | "uploading";

/** A file headed for a library path, which waits for confirmation when the path is taken. */
export interface PendingWrite extends MediaLocation {
  file: File;
  /** Picked to replace that file, rather than uploaded under its own name. */
  replacing: boolean;
}

/** How many picked images are decoded at once, each held uncompressed while it is. */
const OPTIMIZE_CONCURRENCY = 2;

interface AddOptions {
  /** Numbers a taken name instead of asking. */
  keepBoth?: boolean;
  onSent?: (paths: string[]) => void;
}

/**
 * An upload into a folder of one library, optimized as it says, which asks
 * before it replaces a file of the same name, in the library or picked along with it.
 */
export function useMediaUpload(
  library: MediaLibraryId,
  onUploaded?: (files: MediaLocation[]) => void,
) {
  const { t } = useTranslation();
  const run = useRunMutation();
  const writeError = useWriteError();
  const mutation = useUploadMedia();
  // How many are on their way, as each may start and end while others are.
  const [preparing, setPreparing] = useState(0);
  const [uploading, setUploading] = useState(0);
  // Writes onto taken paths, each confirmed on its own.
  const [conflicts, setConflicts] = useState<PendingWrite[]>([]);
  const settings = mediaLibrary(config.media, library).imageOptimization;
  // The paths of uploads on their way, which the listing does not have yet.
  const sending = useRef(new Set<string>());

  // A replacement keeps its format, since references address it by its path and extension.
  const optimize = async (file: File, keepFormat: boolean): Promise<File | null> => {
    try {
      return await optimizeImage(
        file,
        settings && keepFormat ? { ...settings, format: undefined } : settings,
      );
    } catch {
      toastError(t(($) => $.media.optimizeFailed, { name: file.name }));

      return null;
    }
  };

  // Each file lands on its own, so those before a failed one are reported as uploaded.
  const send = (
    writes: PendingWrite[],
    overwrite: boolean,
    onSent?: (paths: string[]) => void,
  ): void => {
    if (writes.length === 0) return;

    for (const { path } of writes) sending.current.add(path);

    setUploading((count) => count + 1);

    void run(
      mutation,
      { writes, overwrite },
      {
        concurrent: true,
        messages: {
          loading: t(($) => $.common.uploading),
          success: ({ failures }) => {
            const count = writes.length - failures.length;
            const reasons = failures
              .map(({ path, error }) => `${basename(path)}: ${writeError(error)}`)
              .join(" ");

            if (count === 0) return { type: "error", priority: "high", title: reasons };

            return {
              type: reasons ? "warning" : "success",
              title: writes.some((write) => write.replacing)
                ? t(($) => $.media.replaced)
                : t(($) => $.media.uploaded, { count }),
              description: reasons || undefined,
            };
          },
        },
        onSuccess: ({ uploaded }) => {
          for (const { path } of writes) sending.current.delete(path);

          setUploading((count) => count - 1);

          if (uploaded.length === 0) return;

          onSent?.(uploaded.map(({ path }) => path));
          onUploaded?.(uploaded);
        },
      },
    );
  };

  // Sends what lands on a free path at once and queues the rest for confirmation.
  const prepare = async (
    writes: () => Promise<PendingWrite[]>,
    { keepBoth = false, onSent }: AddOptions = {},
  ): Promise<void> => {
    setPreparing((count) => count + 1);

    try {
      const queued: PendingWrite[] = [];
      const free: PendingWrite[] = [];

      const prepared = await writes();
      // Only a repository library has names to clash, an object store names every upload by its content.
      const transactional = isTransactionalMedia(library);
      // Read once a pick is prepared, which may take a while.
      const files = transactional ? await queryClient.fetchQuery(mediaQuery(library)) : [];
      const paths = takenPaths(files);
      const folders = paths.difference(new Set(files.map(({ path }) => path)));
      const taken = paths.union(sending.current);

      for (const write of prepared) {
        // A folder cannot be overwritten, so there is nothing to ask.
        const path =
          transactional && (keepBoth || folders.has(write.path))
            ? uniqueMediaPath(write.path, taken)
            : write.path;

        (write.replacing || (transactional && taken.has(path)) ? queued : free).push({
          ...write,
          path,
        });
        taken.add(path);
      }

      // Another pick may still wait for its confirmation.
      setConflicts((queue) => [...queue, ...queued]);
      send(free, false, onSent);
    } catch (error) {
      toastError(errorMessage(error));
    } finally {
      setPreparing((count) => count - 1);
    }
  };

  const add = (picked: File[], dir: string, options?: AddOptions): Promise<void> =>
    prepare(async () => {
      const files = await inParallel(picked, (raw) => optimize(raw, false), OPTIMIZE_CONCURRENCY);

      return Promise.all(
        files
          .filter((file) => file !== null)
          .map(async (file) => ({
            library,
            // A repository file is served by the site, whose build cannot address `#` or `?`.
            path: await uploadPath({
              library,
              path: join(dir, library === "repo" ? repoAssetName(file.name) : file.name),
            }),
            file,
            replacing: false,
          })),
      );
    }, options);

  const replace = async (path: string): Promise<void> => {
    const [raw] = await pickFiles(extname(path), false);

    if (!raw) return;

    if (mediaContentType(raw.name) !== mediaContentType(path)) {
      toastError(t(($) => $.media.replaceType, { name: basename(path) }));

      return;
    }

    await prepare(async () => {
      const file = await optimize(raw, true);

      return file ? [{ library, path, file, replacing: true }] : [];
    });
  };

  // By identity, as the queue may have moved on by the time an upload ends or is cancelled.
  const settle = (write: PendingWrite) => setConflicts((queue) => queue.filter((w) => w !== write));
  const conflict = conflicts[0] ?? null;

  const status: UploadStatus = uploading > 0 ? "uploading" : preparing > 0 ? "preparing" : "idle";

  return {
    status,
    /** Uploads files into `dir` under their own names, numbered to `keepBoth` where one is taken. */
    add,
    /** Picks a file of the same type to put in place of the one at `path`. */
    replace,
    /** The props of the dialog that confirms a write over an existing file. */
    overwrite: {
      write: conflict,
      isPending: uploading > 0,
      onConfirm: () => {
        if (conflict) send([conflict], true, () => settle(conflict));
      },
      onCancel: () => {
        if (conflict) settle(conflict);
      },
    },
  };
}
