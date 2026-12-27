import { Fragment, useMemo, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { createFileRoute, notFound, useNavigate } from "@tanstack/react-router";
import { basename } from "pathe";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { ImageOff, ScanSearch, Trash2 } from "lucide-react";
import {
  mediaQuery,
  referencesQuery,
  trashQuery,
  useMedia,
  useMediaSizes,
  useTrash,
  useTrashUnused,
} from "@/client/queries/use-media";
import { config } from "@/client/lib/config";
import { hooks } from "virtual:astronaut-cms/ui";
import { preload } from "@/client/lib/query-client";
import { listDirectory, validateDirSearch } from "@/client/lib/entry-tree";
import {
  formatSize,
  libraryLabel,
  searchMedia,
  takenPaths,
  uploadAccept,
} from "@/client/lib/media";
import { useOperation } from "@/client/hooks/use-operation";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { danglingReferences, mediaUsage } from "@/shared/references";
import { referenceLabel } from "@/client/lib/reference-label";
import type { ScanProgress } from "@/shared/reference-scan";
import { UNUSED_GRACE_MS } from "@/shared/operations";
import { repoMediaWriteIssue } from "@/shared/validation";
import {
  isTransactionalMedia,
  mediaKind,
  mediaLibrary,
  parseMediaLibrary,
  type MediaLibraryId,
  type MediaLocation,
} from "@/shared/media";
import type { MediaFile } from "@/shared/types";
import { ErrorBanner } from "@/client/components/error-banner";
import { PressedCheck } from "@/client/components/pressed-check";
import { useReferenceCheck } from "@/client/hooks/use-reference-check";
import { useRetained } from "@/client/hooks/use-retained";
import { ReferenceConfirmDialog, ReferenceSummary } from "@/client/components/reference-summary";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { CollapsibleItem } from "@/client/components/collapsible-item";
import { IconButton } from "@/client/components/icon-button";
import { MediaLightbox } from "@/client/components/media-lightbox";
import { PageHeader } from "@/client/components/page-header";
import { PathDialog } from "@/client/components/path-dialog";
import {
  FileName,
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
import { SearchInput } from "@/client/components/search-input";
import { Button } from "@/client/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/client/components/ui/item";
import { Badge } from "@/client/components/ui/badge";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";
import { Toggle } from "@/client/components/ui/toggle";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/client/components/ui/dropdown-menu";

export const Route = createFileRoute("/media/$library")({
  params: {
    parse: ({ library }): { library: MediaLibraryId } => {
      const id = parseMediaLibrary(config.media, library);

      if (!id) throw notFound();

      return { library: id };
    },
    stringify: ({ library }) => ({ library }),
  },
  validateSearch: validateDirSearch,
  loader: ({ params: { library } }) =>
    Promise.all([
      preload(mediaQuery(library)),
      !isTransactionalMedia(library) && preload(trashQuery(library)),
    ]),
  pendingComponent: MediaSkeleton,
  component: MediaRoute,
});

const GRID = "grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))]";

function MediaSkeleton() {
  return (
    <div className={GRID}>
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <MediaTileSkeleton key={i} />
      ))}
    </div>
  );
}

/** Keyed by the library, so switching between them starts from a fresh view. */
function MediaRoute() {
  const { library } = Route.useParams();

  return <MediaLibrary key={library} library={library} />;
}

const MiddleDot = () => <span aria-hidden="true"> · </span>;

function LibraryTile({
  library,
  file,
  size,
  usage,
  known,
  busy,
  searching,
  editable,
  onPreview,
  onRename,
  onReplace,
  onDelete,
}: {
  library: MediaLibraryId;
  file: MediaFile;
  /** Undefined while it loads. */
  size: number | undefined;
  usage: { count: number; site: boolean } | undefined;
  /** Whether a file without `usage` is known to be unused. */
  known: boolean;
  busy: boolean;
  searching: boolean;
  /** False for a file the site itself uses, which only its code may move. */
  editable: boolean;
  onPreview: (file: MediaFile) => void;
  onRename: (target: MediaLocation) => void;
  onReplace: (path: string) => void;
  onDelete: (target: MediaLocation) => void;
}) {
  const { t } = useTranslation();
  const { path } = file;
  // The CMS writes no new SVG and the like into the repository, so nothing could replace one.
  const replaceable =
    library !== "repo" || !repoMediaWriteIssue(path, config.media.repo.extensions);
  const labels = usage
    ? [
        usage.site && t(($) => $.media.siteMedia),
        usage.count > 0 && t(($) => $.media.uses, { count: usage.count }),
      ]
    : [known && t(($) => $.media.unused)];

  return (
    <MediaTile
      library={library}
      file={file}
      label={searching ? path : undefined}
      open={
        mediaKind(path) === "file"
          ? undefined
          : {
              label: t(($) => $.media.preview, { name: basename(path) }),
              onClick: () => onPreview(file),
            }
      }
      actions={
        editable && (
          <>
            <DropdownMenuItem onClick={() => onRename({ library, path })}>
              {t(($) => $.common.rename)}
            </DropdownMenuItem>
            {replaceable && (
              <DropdownMenuItem disabled={busy} onClick={() => onReplace(path)}>
                {t(($) => $.common.replace)}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => onDelete({ library, path })}>
              {t(($) => $.common.delete)}
            </DropdownMenuItem>
          </>
        )
      }
    >
      <span className="block text-muted-foreground">
        {size === undefined ? "…" : formatSize(size)}
        {labels.map(
          (label, index) =>
            label && (
              <Fragment key={index}>
                <MiddleDot />
                {label}
              </Fragment>
            ),
        )}
      </span>
    </MediaTile>
  );
}

function MediaLibrary({ library }: { library: MediaLibraryId }) {
  const { t } = useTranslation();
  const run = useRunMutation();
  const refusal = usePathRefusal();
  const navigate = useNavigate({ from: Route.fullPath });
  const { dir = "" } = Route.useSearch();
  const { data: files, error } = useMedia(library);
  const deleteMutation = useOperation("deleteMedia");
  const renameMutation = useOperation("renameMedia");
  const trashUnusedMutation = useTrashUnused();
  const upload = useMediaUpload(library);
  const live = !isTransactionalMedia(library);

  const [deleteTarget, setDeleteTarget] = useState<MediaLocation | null>(null);
  const [renameTarget, setRenameTarget] = useState<MediaLocation | null>(null);
  const [lightboxFile, setLightboxFile] = useState<MediaFile | null>(null);
  const [unusedOnly, setUnusedOnly] = useState(false);
  const [confirmingTrash, setConfirmingTrash] = useState(false);
  const [filter, setFilter] = useState("");
  // Whether files are dragged over the page, which a drop uploads into the open folder.
  const [dragging, setDragging] = useState(false);
  // Dragged from the page, an image carries files too, which are in the library already.
  const ownDrag = useRef(false);
  const carriesFiles = ({ dataTransfer }: DragEvent) =>
    !ownDrag.current && dataTransfer.types.includes("Files");
  const query = filter.trim();

  const setDir = (next: string): void => {
    void navigate({ search: next ? { dir: next } : {} });
  };

  // A scan reads every entry, a batch per request, so it waits to be asked for.
  const [showUsage, setShowUsage] = useState(false);
  const [progress, setProgress] = useState<ScanProgress>();
  const usageQuery = useQuery({ ...referencesQuery(setProgress), enabled: showUsage });
  const index = showUsage ? usageQuery.data?.index : undefined;
  const indexError = showUsage ? usageQuery.error : null;
  const scanning = showUsage && usageQuery.isFetching;
  const deleteCheck = useReferenceCheck(deleteTarget, "delete");
  // The last target, so its dialog keeps its content while it closes.
  const renaming = useRetained(renameTarget);
  const renameCheck = useReferenceCheck(renaming, "rename");

  const { used, stale, hookError } = useMemo(() => {
    const paths = files?.map((file) => file.path) ?? [];
    const stale = index ? danglingReferences(index, library, paths) : [];

    try {
      return { used: mediaUsage(index, library, paths, hooks.isSiteMedia), stale, hookError: null };
    } catch (error) {
      return {
        used: mediaUsage(index, library, paths),
        stale,
        hookError: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }, [library, files, index]);
  const complete = !!index && !indexError && !hookError;
  const taken = useMemo(() => takenPaths(files ?? []), [files]);
  const unusedCount = (files?.length ?? 0) - used.size;

  // Everything in this folder, before the unused filter narrows it to what is on screen.
  const { folders, files: dirFiles } = useMemo(
    () =>
      query
        ? { folders: [], files: searchMedia(files ?? [], query) }
        : listDirectory(files ?? [], dir, (file) => file.path),
    [files, dir, query],
  );

  const currentFiles = useMemo(
    () => (unusedOnly && complete ? dirFiles.filter((file) => !used.has(file.path)) : dirFiles),
    [dirFiles, unusedOnly, complete, used],
  );

  const { items: pageFiles, ...pager } = usePages(
    currentFiles,
    JSON.stringify([dir, query, unusedOnly]),
  );
  const grid = useRef<HTMLDivElement>(null);
  const sizes = useMediaSizes(library, files ?? [], pageFiles);

  const handleDelete = (target: MediaLocation, revisions: Record<string, string>) => {
    void run(
      deleteMutation,
      { ...target, revisions },
      {
        messages: { loading: t(($) => $.common.deleting), success: t(($) => $.media.deleted) },
        onSuccess: () => setDeleteTarget(null),
      },
    );
  };

  const handleTrashUnused = () => {
    setConfirmingTrash(false);
    const cutoff = Date.now() - UNUSED_GRACE_MS;
    // Without the files known to be used, which spares scanning for them.
    const paths = (files ?? []).flatMap(({ path, modified }) =>
      modified !== undefined && modified < cutoff && !used.has(path) ? [path] : [],
    );

    void run(
      trashUnusedMutation,
      { library, paths },
      {
        messages: {
          loading: t(($) => $.common.deleting),
          success: (count) => ({
            type: "success",
            title: t(($) => $.media.trashedUnused, { count }),
          }),
        },
      },
    );
  };

  const handleRename = (name: string) => {
    if (!renameTarget || !renameCheck.ready || !renameCheck.scan) return;

    void run(
      renameMutation,
      { library, from: renameTarget.path, to: name, ...renameCheck.scan },
      {
        messages: { loading: t(($) => $.common.renaming), success: t(($) => $.media.renamed) },
        onSuccess: () => setRenameTarget(null),
      },
    );
  };

  const validateRename = (name: string): string | null =>
    refusal.rename(
      renaming?.path ?? "",
      name,
      mediaLibrary(config.media, library).extensions,
      library === "repo",
      (value) => taken.has(value),
    );

  const failure = error && (
    <ErrorBanner className="mb-3">
      {t(($) => $.media.failedLoad, { message: error.message })}
    </ErrorBanner>
  );

  // Only files that never loaded are replaced by the failure, a failed refetch keeps them.
  if (!files) return failure || <MediaSkeleton />;

  return (
    <div
      className={cn(
        "-m-1 min-h-0 flex-1 overflow-auto p-1",
        dragging && "rounded-lg outline-2 -outline-offset-2 outline-ring outline-dashed",
      )}
      onDragStart={() => {
        ownDrag.current = true;
      }}
      onDragEnd={() => {
        ownDrag.current = false;
      }}
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;

        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={({ currentTarget, relatedTarget }) => {
        // Also fired on moving between children, which stays over the page.
        if (!(relatedTarget instanceof Node && currentTarget.contains(relatedTarget))) {
          setDragging(false);
        }
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;

        event.preventDefault();
        setDragging(false);
        void upload.add([...event.dataTransfer.files], dir);
      }}
    >
      <PageHeader
        title={libraryLabel(library)}
        // An object store has no draft branch: what is uploaded or deleted here
        // is live at once, unlike a library in the repository.
        description={live && t(($) => $.media.immediate)}
        actions={
          <>
            {!index && (
              <Button
                variant="outline"
                disabled={scanning}
                onClick={() => (showUsage ? void usageQuery.refetch() : setShowUsage(true))}
              >
                <ScanSearch />
                {!scanning
                  ? t(($) => $.media.showUsage)
                  : progress
                    ? t(($) => $.media.scanProgress, { ...progress })
                    : t(($) => $.media.scanningReferences)}
              </Button>
            )}
            {complete && (
              <>
                <span className="w-full text-sm text-muted-foreground sm:w-auto">
                  {t(($) => $.media.unusedCount, { count: unusedCount, total: files.length })}
                </span>
                <Toggle variant="outline" pressed={unusedOnly} onPressedChange={setUnusedOnly}>
                  <PressedCheck />
                  {t(($) => $.media.unusedOnly)}
                </Toggle>
                {live && (
                  <Button
                    variant="outline"
                    title={t(($) => $.media.trashUnusedHint)}
                    disabled={unusedCount === 0 || trashUnusedMutation.isPending}
                    onClick={() => setConfirmingTrash(true)}
                  >
                    <Trash2 />
                    {t(($) => $.media.trashUnused)}
                  </Button>
                )}
              </>
            )}
            <NewFolderButton dir={dir} files={files} onCreate={setDir} />
            <UploadButton
              accept={uploadAccept(library)}
              multiple
              status={upload.status}
              onPick={(picked) => void upload.add(picked, dir)}
            />
          </>
        }
      />

      {failure}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput
          label={t(($) => $.media.filterPlaceholder)}
          value={filter}
          onChange={setFilter}
          className="w-full sm:max-w-xs"
        />
        <MediaBreadcrumbs library={library} dir={dir} onNavigate={setDir} />
      </div>

      {stale.length > 0 && (
        <div className="mb-3">
          <ErrorBanner title={t(($) => $.media.staleTitle, { count: stale.length })}>
            <ul className="list-disc pl-5 text-xs">
              {stale.map((reference, i) => (
                <li key={i}>
                  {referenceLabel(reference)} → <code>{reference.path}</code>
                </li>
              ))}
            </ul>
          </ErrorBanner>
        </div>
      )}

      {indexError && (
        <ErrorBanner>
          {t(($) => $.media.referencesUnavailable, { message: indexError.message })}
        </ErrorBanner>
      )}

      {hookError && (
        <ErrorBanner>
          {t(($) => $.media.siteUsageUnavailable, { message: hookError.message })}
        </ErrorBanner>
      )}

      {folders.length === 0 && currentFiles.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ImageOff />
            </EmptyMedia>
            <EmptyTitle>
              {unusedOnly && complete ? t(($) => $.media.noUnused) : t(($) => $.media.noFiles)}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}

      <div ref={grid} tabIndex={-1} className={cn(GRID, "outline-none")}>
        {pager.page === 0 &&
          folders.map(({ name, path }) => (
            <FolderTile key={path} name={name} onOpen={() => setDir(path)} />
          ))}

        {pageFiles.map((file) => (
          <LibraryTile
            key={file.path}
            library={library}
            file={file}
            size={file.size ?? sizes.get(file.path)}
            usage={used.get(file.path)}
            known={complete}
            busy={upload.status !== "idle"}
            searching={query.length > 0}
            editable={!used.get(file.path)?.site}
            onPreview={setLightboxFile}
            onRename={setRenameTarget}
            onReplace={(path) => void upload.replace(path)}
            onDelete={setDeleteTarget}
          />
        ))}
      </div>

      <div className="mt-6 empty:hidden">
        <Pager
          {...pager}
          onPage={(page) => {
            pager.onPage(page);
            grid.current?.scrollIntoView();
            // The next Tab goes on from the top of the page shown, not from below it.
            grid.current?.focus({ preventScroll: true });
          }}
        />
      </div>

      {live && <TrashPanel library={library} />}

      <OverwriteDialog {...upload.overwrite} />

      <ConfirmDialog
        open={confirmingTrash}
        title={t(($) => $.media.trashUnused)}
        description={t(($) => $.media.trashUnusedMessage)}
        confirmLabel={t(($) => $.media.trashUnused)}
        pendingLabel={t(($) => $.common.deleting)}
        isPending={trashUnusedMutation.isPending}
        variant="destructive"
        onConfirm={handleTrashUnused}
        onCancel={() => setConfirmingTrash(false)}
      />
      <ReferenceConfirmDialog
        check={deleteCheck}
        isPending={deleteMutation.isPending}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      <PathDialog
        open={renameTarget !== null}
        title={t(($) => $.media.renameFile)}
        description={t(($) => $.media.current, { name: renaming?.path ?? "" })}
        initialValue={renaming?.path ?? ""}
        confirmLabel={t(($) => $.common.rename)}
        pendingLabel={t(($) => $.common.renaming)}
        isPending={renameMutation.isPending}
        disabled={!renameCheck.ready}
        requireChange
        validate={validateRename}
        onSubmit={handleRename}
        onCancel={() => setRenameTarget(null)}
      >
        <ReferenceSummary check={renameCheck} />
      </PathDialog>

      <MediaLightbox library={library} file={lightboxFile} onCancel={() => setLightboxFile(null)} />
    </div>
  );
}

/** An object store's deletions that can still be undone, nothing where there are none. */
function TrashPanel({ library }: { library: MediaLibraryId }) {
  const { t, i18n } = useTranslation();
  const run = useRunMutation();
  const { data: trashed } = useTrash(library);
  const restore = useOperation("restoreMedia");
  const purge = useOperation("purgeTrash");
  const [purgeTarget, setPurgeTarget] = useState<string | null>(null);
  const target = trashed?.find((file) => file.id === purgeTarget) ?? null;
  const purging = useRetained(target);

  if (!trashed?.length) return null;

  const restoringId = restore.isPending ? restore.variables.id : null;

  return (
    <div className="mt-8">
      <CollapsibleItem
        icon={<Trash2 />}
        label={
          <ItemTitle>
            {t(($) => $.media.trash)}
            <Badge variant="secondary">{trashed.length}</Badge>
          </ItemTitle>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">{t(($) => $.media.trashHint)}</p>

          <ItemGroup>
            {trashed.map((file) => (
              <Item key={file.id} variant="outline" size="xs" role="listitem">
                <ItemContent className="min-w-0">
                  <FileName path={file.path} />
                  <ItemDescription>
                    {formatSize(file.size)}
                    <MiddleDot />
                    {t(($) => $.media.deletedAt, {
                      when: new Date(file.deletedAt).toLocaleString(i18n.language),
                    })}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={restore.isPending}
                    onClick={() =>
                      run(
                        restore,
                        { library, id: file.id },
                        {
                          messages: {
                            loading: t(($) => $.media.restoring),
                            success: t(($) => $.media.restored),
                          },
                        },
                      )
                    }
                  >
                    {restoringId === file.id
                      ? t(($) => $.media.restoring)
                      : t(($) => $.media.restore)}
                  </Button>
                  <IconButton
                    className="text-muted-foreground hover:text-destructive"
                    label={t(($) => $.media.purge)}
                    onClick={() => setPurgeTarget(file.id)}
                  >
                    <Trash2 />
                  </IconButton>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </div>
      </CollapsibleItem>

      <ConfirmDialog
        open={target !== null}
        title={t(($) => $.media.purgeTitle)}
        description={t(($) => $.media.purgeMessage, { name: purging?.path ?? "" })}
        confirmLabel={t(($) => $.media.purge)}
        pendingLabel={t(($) => $.common.deleting)}
        isPending={purge.isPending}
        variant="destructive"
        onConfirm={() => {
          if (!target) return;

          void run(
            purge,
            { library, id: target.id },
            {
              messages: { loading: t(($) => $.common.deleting), success: t(($) => $.media.purged) },
              onSuccess: () => setPurgeTarget(null),
            },
          );
        }}
        onCancel={() => setPurgeTarget(null)}
      />
    </div>
  );
}
