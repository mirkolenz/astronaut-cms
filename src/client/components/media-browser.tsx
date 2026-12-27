import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight, Folder } from "lucide-react";
import { useTranslation } from "react-i18next";
import { basename, join } from "pathe";
import { cn } from "cn";
import { dirSegments } from "@/client/lib/entry-tree";
import { libraryLabel, pickFiles, takenPaths } from "@/client/lib/media";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import type { PendingWrite, UploadStatus } from "@/client/hooks/use-media-upload";
import type { MediaLibraryId } from "@/shared/media";
import type { MediaFile } from "@/shared/types";
import { Button } from "@/client/components/ui/button";
import { ActionsMenu } from "@/client/components/actions-menu";
import { Skeleton } from "@/client/components/ui/skeleton";
import { ButtonBreadcrumbs } from "@/client/components/button-breadcrumbs";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { useRetained } from "@/client/hooks/use-retained";
import { IconButton, LabelTooltip } from "@/client/components/icon-button";
import { MediaThumbnail } from "@/client/components/media-thumbnail";
import { PathDialog } from "@/client/components/path-dialog";

export function MediaBreadcrumbs({
  library,
  dir,
  onNavigate,
}: {
  library: MediaLibraryId;
  dir: string;
  onNavigate: (dir: string) => void;
}) {
  const segments = dirSegments(dir);
  const current = segments.pop();

  if (!current) return null;

  return (
    <ButtonBreadcrumbs
      label={libraryLabel(library)}
      crumbs={[
        { label: libraryLabel(library), onSelect: () => onNavigate("") },
        ...segments.map(({ name, path }) => ({ label: name, onSelect: () => onNavigate(path) })),
      ]}
      current={current.name}
    />
  );
}

const TILE = "group/tile flex min-w-0 flex-col gap-2 rounded-3xl text-left text-sm outline-none";
// The focus ring is inset, since the scrolled grid would cut one off at its edge.
const PREVIEW =
  "flex h-36 w-full items-center justify-center overflow-hidden rounded-3xl bg-muted transition-colors inset-ring-ring/50 group-focus-visible/tile:inset-ring-3 group-[button]/tile:group-hover/tile:bg-muted-foreground/15";

/** A folder in a grid of files. */
export function FolderTile({
  name,
  onOpen,
  className,
}: {
  name: string;
  onOpen: () => void;
  /** Sizes the preview. */
  className?: string;
}) {
  return (
    <button type="button" onClick={onOpen} className={TILE}>
      <span className={cn(PREVIEW, className)}>
        <Folder className="size-10 text-muted-foreground" />
      </span>
      <span className="block w-full truncate px-2 font-medium">{name}</span>
    </button>
  );
}

/** A file name cut to its tile's width, with the full path on hover. */
export function FileName({ path, label = path }: { path: string; label?: string }) {
  return (
    <LabelTooltip label={path}>
      <span className="block truncate font-medium">{label}</span>
    </LabelTooltip>
  );
}

/** A file in a grid of files: its thumbnail, then its name and `children` below. */
export function MediaTile({
  library,
  file,
  label = basename(file.path),
  open,
  actions,
  className,
  children,
}: {
  library: MediaLibraryId;
  file: MediaFile;
  /** The name shown, the full path shows on hover. */
  label?: string;
  /** Makes the whole tile a button, such as one that previews or picks the file. */
  open?: { label: string; onClick: () => void };
  /** Menu items, behind a button that is always there, for keyboard and touch alike. */
  actions?: ReactNode;
  /** Sizes the thumbnail. */
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  // Spans only, since a button may hold nothing else.
  const body = (
    <>
      <span className={cn(PREVIEW, className)}>
        <MediaThumbnail library={library} file={file} className="h-full w-full object-contain" />
      </span>
      <span className="block w-full px-2">
        <FileName path={file.path} label={label} />
        {children}
      </span>
    </>
  );

  return (
    <div className="relative min-w-0">
      {open ? (
        <button
          type="button"
          onClick={open.onClick}
          aria-label={open.label}
          className={cn(TILE, "w-full")}
        >
          {body}
        </button>
      ) : (
        <div className={TILE}>{body}</div>
      )}
      {actions && (
        <ActionsMenu
          label={t(($) => $.media.actionsFor, { name: label })}
          variant="secondary"
          size="icon-sm"
          className="absolute top-2 right-2 bg-background/80 backdrop-blur-sm"
        >
          {actions}
        </ActionsMenu>
      )}
    </div>
  );
}

/** Shaped like a {@link MediaTile}, so the grid keeps its height once the files arrive. */
export function MediaTileSkeleton({ className }: { className?: string }) {
  return (
    <div className="space-y-2">
      <Skeleton className={cn("h-36 rounded-3xl", className)} />
      <Skeleton className="mx-2 h-4 w-2/3" />
    </div>
  );
}

/** Steps through the pages of a grid, nothing where there is only one. */
export function Pager({
  page,
  pages,
  onPage,
}: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  const { t } = useTranslation();

  if (pages === 1) return null;

  return (
    <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
      <IconButton
        label={t(($) => $.media.previousPage)}
        size="icon-sm"
        disabled={page === 0}
        focusableWhenDisabled
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft />
      </IconButton>
      <span aria-live="polite">{t(($) => $.media.page, { page: page + 1, pages })}</span>
      <IconButton
        label={t(($) => $.media.nextPage)}
        size="icon-sm"
        disabled={page === pages - 1}
        focusableWhenDisabled
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight />
      </IconButton>
    </div>
  );
}

/**
 * Opens a folder that need not exist yet. Neither a repository nor an object
 * store holds an empty directory, so the folder is only a place to upload into
 * and exists once the first file lands in it.
 */
export function NewFolderButton({
  dir,
  files,
  onCreate,
}: {
  dir: string;
  files: MediaFile[] | undefined;
  onCreate: (dir: string) => void;
}) {
  const { t } = useTranslation();
  const refusal = usePathRefusal();
  const [open, setOpen] = useState(false);
  const taken = useMemo(() => takenPaths(files ?? []), [files]);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        {t(($) => $.media.newFolder)}
      </Button>
      <PathDialog
        open={open}
        title={t(($) => $.media.newFolder)}
        confirmLabel={t(($) => $.common.create)}
        validate={(name) => refusal.media(name, (value) => taken.has(join(dir, value)))}
        onSubmit={(name) => {
          onCreate(join(dir, name));
          setOpen(false);
        }}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}

/** Confirms a write over an existing file, for `useMediaUpload`. */
export function OverwriteDialog({
  write,
  isPending,
  onConfirm,
  onCancel,
}: {
  write: PendingWrite | null;
  isPending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const shown = useRetained(write);
  const name = shown ? basename(shown.path) : "";

  return (
    <ConfirmDialog
      open={write !== null}
      title={shown?.replacing ? t(($) => $.media.replaceFile) : t(($) => $.media.fileExists)}
      description={
        shown?.replacing
          ? t(($) => $.media.replaceFileMessage, { name, file: shown.file.name })
          : t(($) => $.media.fileExistsMessage, { name })
      }
      confirmLabel={shown?.replacing ? t(($) => $.common.replace) : t(($) => $.common.overwrite)}
      pendingLabel={t(($) => $.common.uploading)}
      isPending={isPending}
      variant="destructive"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

/** The upload control of `useMediaUpload`. */
export function UploadButton({
  accept,
  multiple = false,
  status,
  onPick,
}: {
  accept?: string;
  multiple?: boolean;
  status: UploadStatus;
  onPick: (files: File[]) => void;
}) {
  const { t } = useTranslation();

  return (
    <Button
      type="button"
      disabled={status !== "idle"}
      onClick={() => {
        void pickFiles(accept, multiple).then((files) => {
          if (files.length) onPick(files);
        });
      }}
    >
      {status === "preparing"
        ? t(($) => $.common.optimizing)
        : status === "uploading"
          ? t(($) => $.common.uploading)
          : t(($) => $.common.upload)}
    </Button>
  );
}
