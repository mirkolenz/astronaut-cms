import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { basename, extname, join } from "pathe";
import { useUploadMedia } from "@/client/queries/use-media";
import config from "@/client/lib/config";
import { optimizeImage } from "@/client/lib/image-utils";
import { mediaPathTaken, pickFiles, uploadPath } from "@/client/lib/media";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { useWriteError } from "@/client/hooks/use-write-error";
import { toast, toastError } from "@/client/components/toast";
import { mediaContentType, mediaLibrary, type MediaLibraryId } from "@/shared/media";
import type { MediaFile } from "@/shared/types";
import { errorMessage } from "@/shared/errors";

export type UploadStatus = "idle" | "preparing" | "uploading";

/** A file headed for a library path, which waits for confirmation when the path is taken. */
export interface PendingWrite {
  path: string;
  file: File;
  /** Picked to replace that file, rather than uploaded under its own name. */
  replacing: boolean;
}

/**
 * An upload into a folder of one library, optimized as it says, which asks
 * before it replaces a file of the same name, in the library or picked along with it.
 */
export function useMediaUpload(
  library: MediaLibraryId,
  files: MediaFile[] | undefined,
  onUploaded?: (path: string) => void,
) {
  const { t } = useTranslation();
  const run = useRunMutation();
  const writeError = useWriteError();
  const mutation = useUploadMedia();
  // From the pick until the upload starts, so nothing can be picked twice in between.
  const [preparing, setPreparing] = useState(false);
  // Writes onto taken paths, each confirmed on its own.
  const [conflicts, setConflicts] = useState<PendingWrite[]>([]);
  const settings = mediaLibrary(config.media, library).imageOptimization;
  // The listing as it is once a pick is prepared, which may take a while.
  const latest = useRef(files);

  latest.current = files;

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
  const send = (writes: PendingWrite[], overwrite: boolean, onSent?: () => void): void => {
    if (writes.length === 0) return;

    run(
      mutation,
      { library, writes, overwrite },
      {
        onSuccess: (failures) => {
          for (const { path, error } of failures) {
            toastError(`${basename(path)}: ${writeError(error)}`);
          }

          const failed = new Set(failures.map(({ path }) => path));
          const landed = writes.filter((write) => !failed.has(write.path));
          const last = landed.at(-1);

          if (!last) return;

          toast(
            last.replacing
              ? t(($) => $.media.replaced)
              : t(($) => $.media.uploaded, { count: landed.length }),
            "success",
          );
          onSent?.();
          onUploaded?.(last.path);
        },
      },
    );
  };

  // Sends what lands on a free path at once and queues the rest for confirmation.
  const prepare = async (writes: () => Promise<PendingWrite[]>): Promise<void> => {
    setPreparing(true);

    try {
      const claimed = new Set<string>();
      const taken: PendingWrite[] = [];
      const free: PendingWrite[] = [];

      for (const write of await writes()) {
        const conflict =
          write.replacing || claimed.has(write.path) || mediaPathTaken(latest.current, write.path);

        claimed.add(write.path);
        (conflict ? taken : free).push(write);
      }

      setConflicts(taken);
      send(free, false);
    } catch (error) {
      toastError(errorMessage(error));
    } finally {
      setPreparing(false);
    }
  };

  const add = (picked: File[], dir: string): Promise<void> =>
    prepare(async () => {
      const files = await Promise.all(picked.map((raw) => optimize(raw, false)));

      return Promise.all(
        files
          .filter((file) => file !== null)
          .map(async (file) => ({
            path: await uploadPath({ library, path: join(dir, file.name) }),
            file,
            replacing: false,
          })),
      );
    });

  const replace = async (path: string): Promise<void> => {
    const [raw] = await pickFiles(extname(path), false);

    if (!raw) return;

    if (mediaContentType(raw.name) !== mediaContentType(path)) {
      toastError(t(($) => $.media.replaceType, { name: basename(path) }));

      return;
    }

    await prepare(async () => {
      const file = await optimize(raw, true);

      return file ? [{ path, file, replacing: true }] : [];
    });
  };

  const next = () => setConflicts((queue) => queue.slice(1));
  const conflict = conflicts[0] ?? null;

  const status: UploadStatus = mutation.isPending ? "uploading" : preparing ? "preparing" : "idle";

  return {
    status,
    /** Uploads files into `dir` under their own names. */
    add,
    /** Picks a file of the same type to put in place of the one at `path`. */
    replace,
    /** The props of the dialog that confirms a write over an existing file. */
    overwrite: {
      write: conflict,
      isPending: mutation.isPending,
      onConfirm: () => {
        if (conflict) send([conflict], true, next);
      },
      onCancel: next,
    },
  };
}
