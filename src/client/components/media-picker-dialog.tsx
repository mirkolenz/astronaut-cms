import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImageOff } from "lucide-react";
import { useMedia } from "@/client/queries/use-media";
import { listDirectory } from "@/client/lib/entry-tree";
import { ErrorBanner } from "@/client/components/error-banner";
import { PressedCheck } from "@/client/components/pressed-check";
import { FormDialog } from "@/client/components/form-dialog";
import {
  FolderTile,
  MediaBreadcrumbs,
  MediaTile,
  MediaTileSkeleton,
  NewFolderButton,
  OverwriteDialog,
  Pager,
  UploadButton,
} from "@/client/components/media-browser";
import { useMediaUpload } from "@/client/hooks/use-media-upload";
import { usePages } from "@/client/hooks/use-pages";
import { config } from "@/client/lib/config";
import { libraryLabel, searchMedia, uploadAccept } from "@/client/lib/media";
import {
  mediaKind,
  mediaLibraries,
  isTransactionalMedia,
  type MediaKind,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import { DialogFooter, DialogHeader, DialogTitle } from "@/client/components/ui/dialog";
import { Button } from "@/client/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/client/components/ui/toggle-group";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";
import { SearchInput } from "@/client/components/search-input";

interface MediaPickerDialogProps {
  open: boolean;
  /** Offers only files of this kind, every file when unset. */
  kind?: Exclude<MediaKind, "file">;
  /** Offers the repository library alone, for a field only a repository file satisfies. */
  repoOnly?: boolean;
  onSelect: (location: MediaLocation) => void;
  onCancel: () => void;
}

/** Picks a library file. Its state mounts only while open, so every opening starts at the top. */
export function MediaPickerDialog({ open, ...props }: MediaPickerDialogProps) {
  return (
    <FormDialog
      open={open}
      onCancel={props.onCancel}
      className="flex flex-col sm:max-w-[min(48rem,calc(100%-2rem))]"
    >
      <MediaPicker {...props} />
    </FormDialog>
  );
}

function MediaPicker({ kind, repoOnly, onSelect, onCancel }: Omit<MediaPickerDialogProps, "open">) {
  const { t } = useTranslation();
  const libraries: MediaLibraryId[] = repoOnly ? ["repo"] : mediaLibraries(config.media);
  const [library, setLibrary] = useState<MediaLibraryId>("repo");
  const { data, isLoading, error } = useMedia(library);
  const [filter, setFilter] = useState("");
  const [dir, setDir] = useState("");
  const live = !isTransactionalMedia(library);
  // A fresh upload is picked at once, unless it is not of the kind asked for.
  const upload = useMediaUpload(library, (uploaded) => {
    const picked = uploaded.findLast(({ path }) => !kind || mediaKind(path) === kind);

    if (picked) onSelect({ library: picked.library, path: picked.path });
  });

  const pickable = useMemo(
    () => (kind ? data?.filter((file) => mediaKind(file.path) === kind) : data) ?? [],
    [data, kind],
  );

  // A filter searches the whole library, since what it names may sit in any folder.
  const query = filter.trim();
  const { folders, files } = useMemo(
    () =>
      query
        ? { folders: [], files: searchMedia(pickable, query) }
        : listDirectory(pickable, dir, (file) => file.path),
    [pickable, dir, query],
  );
  const { items: pageFiles, ...pager } = usePages(files, JSON.stringify([library, dir, query]));

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t(($) => $.media.selectMedia)}</DialogTitle>
      </DialogHeader>

      {libraries.length > 1 && (
        <ToggleGroup
          variant="outline"
          size="sm"
          spacing={0}
          value={[library]}
          onValueChange={([value]) => {
            const picked = libraries.find((id) => id === value);

            if (!picked) return;

            setLibrary(picked);
            setDir("");
            setFilter("");
          }}
        >
          {libraries.map((id) => (
            <ToggleGroupItem key={id} value={id}>
              <PressedCheck />
              {libraryLabel(id)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}

      {live && <p className="text-sm text-muted-foreground">{t(($) => $.media.immediate)}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          label={t(($) => $.media.filterPlaceholder)}
          value={filter}
          onChange={setFilter}
          className="flex-1 basis-full sm:basis-0"
        />
        <NewFolderButton dir={dir} files={data} onCreate={setDir} />
        <UploadButton
          accept={uploadAccept(library, kind)}
          status={upload.status}
          onPick={(picked) => void upload.add(picked, dir)}
        />
      </div>

      {!query && <MediaBreadcrumbs library={library} dir={dir} onNavigate={setDir} />}

      {error && !data ? (
        <ErrorBanner>{t(($) => $.media.failedLoad, { message: error.message })}</ErrorBanner>
      ) : (
        // Keyed by the page, so each starts at its top.
        <div
          key={pager.page}
          className="grid max-h-[60vh] grid-cols-2 gap-4 overflow-y-auto sm:grid-cols-4"
        >
          {isLoading && [1, 2, 3, 4].map((i) => <MediaTileSkeleton key={i} className="h-24" />)}
          {pager.page === 0 &&
            folders.map(({ name, path }) => (
              <FolderTile key={path} name={name} onOpen={() => setDir(path)} className="h-24" />
            ))}
          {pageFiles.map((file) => (
            <MediaTile
              key={file.path}
              library={library}
              file={file}
              label={query ? file.path : undefined}
              open={{ label: file.path, onClick: () => onSelect({ library, path: file.path }) }}
              className="h-24"
            />
          ))}
          {data && folders.length === 0 && files.length === 0 && (
            <Empty className="col-span-full">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ImageOff />
                </EmptyMedia>
                <EmptyTitle>{t(($) => $.media.noFiles)}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      )}

      <Pager {...pager} />

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t(($) => $.common.cancel)}
        </Button>
      </DialogFooter>

      <OverwriteDialog {...upload.overwrite} />
    </>
  );
}
