import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { createFileRoute, notFound, useNavigate } from "@tanstack/react-router";
import { basename, dirname, join } from "pathe";
import { useQuery } from "@tanstack/react-query";
import { ImageOff, Trash2 } from "lucide-react";
import {
  mediaQuery,
  referencesQuery,
  trashQuery,
  useMedia,
  useTrash,
} from "@/client/queries/use-media";
import config from "@/client/lib/config";
import { hooks } from "virtual:astronaut-cms/user-config";
import { preload } from "@/client/lib/query-client";
import { listDirectory, validateDirSearch } from "@/client/lib/entry-tree";
import { formatSize, libraryLabel, mediaPathTaken, uploadAccept } from "@/client/lib/media";
import { useOperation } from "@/client/hooks/use-operation";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { describeReference, mediaUsage, staleReferences } from "@/shared/references";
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
import { useReferenceCheck } from "@/client/hooks/use-reference-check";
import { ReferenceConfirmDialog, ReferenceSummary } from "@/client/components/reference-summary";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { DisclosureChevron } from "@/client/components/disclosure-chevron";
import { IconButton } from "@/client/components/icon-button";
import { MediaLightbox } from "@/client/components/media-lightbox";
import { PageHeader } from "@/client/components/page-header";
import { PathDialog } from "@/client/components/path-dialog";
import {
  FileName,
  FolderCard,
  MediaBreadcrumbs,
  MediaTile,
  MediaTileSkeleton,
  NewFolderButton,
  OverwriteDialog,
  UploadButton,
} from "@/client/components/media-browser";
import { useMediaUpload } from "@/client/hooks/use-media-upload";
import { Button } from "@/client/components/ui/button";
import { Card } from "@/client/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/client/components/ui/collapsible";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
} from "@/client/components/ui/item";
import { Toggle } from "@/client/components/ui/toggle";
import { Badge } from "@/client/components/ui/badge";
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
    Promise.all([preload(mediaQuery(library)), preload(trashQuery(library))]),
  pendingComponent: MediaSkeleton,
  component: MediaRoute,
});

function MediaSkeleton() {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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

function MediaLibrary({ library }: { library: MediaLibraryId }) {
  const { t } = useTranslation();
  const run = useRunMutation();
  const refusal = usePathRefusal();
  const navigate = useNavigate({ from: Route.fullPath });
  const { dir = "" } = Route.useSearch();
  const { data: files, error } = useMedia(library);
  const deleteMutation = useOperation("deleteMedia");
  const renameMutation = useOperation("renameMedia");
  const upload = useMediaUpload(library, files);

  const [deleteTarget, setDeleteTarget] = useState<MediaLocation | null>(null);
  const [renameTarget, setRenameTarget] = useState<MediaLocation | null>(null);
  const [lightboxFile, setLightboxFile] = useState<MediaFile | null>(null);
  const [unusedOnly, setUnusedOnly] = useState(false);

  const setDir = (next: string): void => {
    void navigate({ search: next ? { dir: next } : {} });
  };

  // Scans are memoized by content, so the usage of every file is loaded up front.
  const { data: index, error: indexError } = useQuery(referencesQuery);
  const deleteCheck = useReferenceCheck(deleteTarget, "delete");
  const renameCheck = useReferenceCheck(renameTarget, "rename");

  const { used, stale, hookError } = useMemo(() => {
    const paths = files?.map((file) => file.path) ?? [];
    const stale = index ? staleReferences(index, library, paths) : [];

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
  const unusedCount = (files?.length ?? 0) - used.size;

  // Everything in this folder, before the unused filter narrows it to what is on screen.
  const { folders, files: dirFiles } = useMemo(
    () => listDirectory(files ?? [], dir, (file) => file.path),
    [files, dir],
  );

  const currentFiles = useMemo(
    () => (unusedOnly && complete ? dirFiles.filter((file) => !used.has(file.path)) : dirFiles),
    [dirFiles, unusedOnly, complete, used],
  );

  const usageLabel = (path: string) => {
    const usage = used.get(path);

    if (!usage) return t(($) => $.media.unused);

    return (
      <>
        {usage.site && t(($) => $.media.siteMedia)}
        {usage.site && usage.count > 0 && <MiddleDot />}
        {usage.count > 0 && t(($) => $.media.uses, { count: usage.count })}
      </>
    );
  };

  const handleDelete = (target: MediaLocation) => {
    run(deleteMutation, target, {
      success: t(($) => $.media.deleted),
      onSuccess: () => setDeleteTarget(null),
    });
  };

  const handleRename = (name: string) => {
    if (!renameTarget || !renameCheck.ready) return;

    run(
      renameMutation,
      { library, from: renameTarget.path, to: join(dirname(renameTarget.path), name) },
      { success: t(($) => $.media.renamed), onSuccess: () => setRenameTarget(null) },
    );
  };

  const validateRename = (name: string): string | null =>
    refusal.file(
      name,
      mediaLibrary(config.media, library).extensions,
      (value) => !!renameTarget && mediaPathTaken(files, join(dirname(renameTarget.path), value)),
    );

  const failure = error && (
    <ErrorBanner className="mb-3">
      {t(($) => $.media.failedLoad, { message: error.message })}
    </ErrorBanner>
  );

  // Only files that never loaded are replaced by the failure, a failed refetch keeps them.
  if (!files) return failure || <MediaSkeleton />;

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader
        title={libraryLabel(library)}
        // An object store has no draft branch: what is uploaded or deleted here
        // is live at once, unlike a library in the repository.
        description={!isTransactionalMedia(config.media, library) && t(($) => $.media.immediate)}
        actions={
          <>
            {complete && (
              <>
                <span className="text-xs text-muted-foreground">
                  {t(($) => $.media.unusedCount, { count: unusedCount, total: files.length })}
                </span>
                <Toggle
                  variant="outline"
                  size="sm"
                  pressed={unusedOnly}
                  onPressedChange={setUnusedOnly}
                >
                  {t(($) => $.media.unusedOnly)}
                </Toggle>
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

      <div className="mb-3">
        <MediaBreadcrumbs library={library} dir={dir} onNavigate={setDir} />
      </div>

      {stale.length > 0 && (
        <div className="mb-3">
          <ErrorBanner title={t(($) => $.media.staleTitle, { count: stale.length })}>
            <ul className="list-disc pl-5 text-xs">
              {stale.map((reference, i) => (
                <li key={i}>
                  {describeReference(reference)} → <code>{reference.path}</code>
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

      <div className="grid auto-rows-fr gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {folders.map(({ name, path }) => (
          <FolderCard key={path} name={name} onOpen={() => setDir(path)} />
        ))}

        {currentFiles.map((file) => (
          <MediaTile
            key={file.path}
            library={library}
            file={file}
            open={
              mediaKind(file.path) === "file"
                ? undefined
                : {
                    label: t(($) => $.media.preview, { name: basename(file.path) }),
                    onClick: () => setLightboxFile(file),
                  }
            }
            actions={
              <>
                <DropdownMenuItem onSelect={() => setRenameTarget({ library, path: file.path })}>
                  {t(($) => $.common.rename)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={upload.status !== "idle"}
                  onSelect={() => void upload.replace(file.path)}
                >
                  {t(($) => $.common.replace)}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => setDeleteTarget({ library, path: file.path })}
                >
                  {t(($) => $.common.delete)}
                </DropdownMenuItem>
              </>
            }
          >
            <span className="block text-muted-foreground">
              {formatSize(file.size)}
              {(complete || used.has(file.path)) && (
                <>
                  <MiddleDot />
                  {usageLabel(file.path)}
                </>
              )}
            </span>
          </MediaTile>
        ))}
      </div>

      <TrashPanel library={library} />

      <OverwriteDialog {...upload.overwrite} />

      <ReferenceConfirmDialog
        check={deleteCheck}
        isPending={deleteMutation.isPending}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      <PathDialog
        open={renameTarget !== null}
        title={t(($) => $.media.renameFile)}
        description={t(($) => $.media.current, { name: basename(renameTarget?.path ?? "") })}
        initialValue={basename(renameTarget?.path ?? "")}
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

/**
 * Deletions that can still be undone.
 *
 * Renders nothing at all when there are none, which is also how a repository
 * library behaves: its deletions are a commit, so `listTrash` answers empty and
 * this never appears. No branch on the backend is needed here.
 */
function TrashPanel({ library }: { library: MediaLibraryId }) {
  const { t, i18n } = useTranslation();
  const run = useRunMutation();
  const { data: trashed } = useTrash(library);
  const restore = useOperation("restoreMedia");
  const purge = useOperation("purgeTrash");
  const [purgeTarget, setPurgeTarget] = useState<string | null>(null);

  if (!trashed?.length) return null;

  const target = trashed.find((file) => file.id === purgeTarget);
  const restoringId = restore.isPending ? restore.variables.id : null;

  return (
    <Card className="mt-6 gap-0 py-0">
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" className="group/disclosure w-full justify-between">
            <span className="flex items-center gap-2">
              {t(($) => $.media.trash)}
              <Badge variant="secondary">{trashed.length}</Badge>
            </span>
            <DisclosureChevron />
          </Button>
        </CollapsibleTrigger>

        <CollapsibleContent className="border-t p-3">
          <p className="mb-3 text-xs text-muted-foreground">{t(($) => $.media.trashHint)}</p>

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
                        { success: t(($) => $.media.restored) },
                      )
                    }
                  >
                    {restoringId === file.id
                      ? t(($) => $.media.restoring)
                      : t(($) => $.media.restore)}
                  </Button>
                  <IconButton
                    className="text-destructive"
                    label={t(($) => $.media.purge)}
                    onClick={() => setPurgeTarget(file.id)}
                  >
                    <Trash2 />
                  </IconButton>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </CollapsibleContent>
      </Collapsible>

      <ConfirmDialog
        open={target !== undefined}
        title={t(($) => $.media.purgeTitle)}
        description={t(($) => $.media.purgeMessage, { name: target?.path ?? "" })}
        confirmLabel={t(($) => $.media.purge)}
        pendingLabel={t(($) => $.common.deleting)}
        isPending={purge.isPending}
        variant="destructive"
        onConfirm={() => {
          if (!target) return;

          run(
            purge,
            { library, id: target.id },
            { success: t(($) => $.media.purged), onSuccess: () => setPurgeTarget(null) },
          );
        }}
        onCancel={() => setPurgeTarget(null)}
      />
    </Card>
  );
}
