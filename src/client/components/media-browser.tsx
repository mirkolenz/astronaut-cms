import { useState } from "react";
import type { ReactNode } from "react";
import { Folder } from "lucide-react";
import { useTranslation } from "react-i18next";
import { basename, join } from "pathe";
import { cn } from "cn";
import { dirSegments } from "@/client/lib/entry-tree";
import { libraryLabel, mediaPathTaken, pickFiles } from "@/client/lib/media";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import type { PendingWrite, UploadStatus } from "@/client/hooks/use-media-upload";
import type { MediaLibraryId } from "@/shared/media";
import type { MediaFile } from "@/shared/types";
import { Button } from "@/client/components/ui/button";
import { Card, CardContent } from "@/client/components/ui/card";
import { ActionsMenu } from "@/client/components/actions-menu";
import { Skeleton } from "@/client/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/client/components/ui/tooltip";
import { ButtonBreadcrumbs } from "@/client/components/button-breadcrumbs";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { MediaThumbnail } from "@/client/components/media-thumbnail";
import { PathDialog } from "@/client/components/path-dialog";

/**
 * The pieces the media library view and the media picker share: walking the
 * library's folders and files, creating a folder, and uploading into the one that is open.
 */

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
      crumbs={[
        { label: libraryLabel(library), onSelect: () => onNavigate("") },
        ...segments.map(({ name, path }) => ({ label: name, onSelect: () => onNavigate(path) })),
      ]}
      current={current.name}
    />
  );
}

/** A folder in a grid of files, as tall as their cards in a grid of equal rows. */
export function FolderCard({ name, onOpen }: { name: string; onOpen: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      onClick={onOpen}
      className="flex h-full flex-col items-center justify-center gap-2 hover:border-accent-foreground/30 hover:bg-accent"
    >
      <Folder className="size-8 text-muted-foreground" />
      <span className="truncate text-sm font-medium text-foreground">{name}</span>
    </Button>
  );
}

/** A file name cut to its card's width, with the full path on hover. */
export function FileName({ path, label = path }: { path: string; label?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="block truncate font-medium">{label}</span>
      </TooltipTrigger>
      <TooltipContent>{path}</TooltipContent>
    </Tooltip>
  );
}

const PREVIEW = "flex h-28 w-full items-center justify-center bg-muted";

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
      <span className="block w-full border-t px-3 py-2 text-left text-xs">
        <FileName path={file.path} label={label} />
        {children}
      </span>
    </>
  );

  return (
    <Card className="relative gap-0 overflow-hidden py-0">
      {open ? (
        <button
          type="button"
          onClick={open.onClick}
          aria-label={open.label}
          className="flex cursor-pointer flex-col outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {body}
        </button>
      ) : (
        body
      )}
      {actions && (
        <ActionsMenu
          label={t(($) => $.media.actionsFor, { name: label })}
          variant="secondary"
          size="icon-sm"
          className="absolute right-1 top-1"
        >
          {actions}
        </ActionsMenu>
      )}
    </Card>
  );
}

/** Shaped like a {@link MediaTile}, so the grid keeps its height once the files arrive. */
export function MediaTileSkeleton({ className }: { className?: string }) {
  return (
    <Card className="gap-0 py-0">
      <Skeleton className={cn("h-28 rounded-none", className)} />
      <CardContent className="space-y-1 border-t px-3 py-2">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
      </CardContent>
    </Card>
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

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        {t(($) => $.media.newFolder)}
      </Button>
      <PathDialog
        open={open}
        title={t(($) => $.media.newFolder)}
        confirmLabel={t(($) => $.common.create)}
        validate={(name) => refusal.media(name, (value) => mediaPathTaken(files, join(dir, value)))}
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
  const name = write ? basename(write.path) : "";

  return (
    <ConfirmDialog
      open={write !== null}
      title={write?.replacing ? t(($) => $.media.replaceFile) : t(($) => $.media.fileExists)}
      description={
        write?.replacing
          ? t(($) => $.media.replaceFileMessage, { name, file: write.file.name })
          : t(($) => $.media.fileExistsMessage, { name })
      }
      confirmLabel={write?.replacing ? t(($) => $.common.replace) : t(($) => $.common.overwrite)}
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
