import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { createFileRoute, notFound, useLocation, useNavigate } from "@tanstack/react-router";
import { entriesQuery, entryQuery, useEntries, useEntry } from "@/client/queries/use-entries";
import { useOperation } from "@/client/hooks/use-operation";
import { EntryFields } from "@/client/components/editors/field-inspector";
import { objectShape } from "@/shared/field-schema";
import { BlockDragProvider } from "@/client/editor/drag";
import { Body, type BodyHandle } from "@/client/components/editors/body-editor";
import { InspectorPanel } from "@/client/components/editors/component-inspector";
import { HistoryControls } from "@/client/components/editors/history-controls";
import { clearHistory, resetForms } from "@/client/stores/form-store";
import { usePageStore, useUnsavedChanges } from "@/client/stores/page-store";
import {
  UnsavedChangesDialog,
  useUnsavedChangesBlocker,
} from "@/client/components/unsaved-changes-dialog";
import { EntryIdDialog } from "@/client/components/entry-id-dialog";
import { useReferenceCheck } from "@/client/hooks/use-reference-check";
import { ReferenceConfirmDialog, ReferenceSummary } from "@/client/components/reference-summary";
import { ErrorBanner } from "@/client/components/error-banner";
import { PageHeader } from "@/client/components/page-header";
import { SaveActions } from "@/client/components/save-actions";
import { LocaleTabs } from "@/client/components/locale-tabs";
import { EntryContext } from "@/client/lib/entry-context";
import { splitLocale } from "@/shared/i18n";
import { useCollectionI18n } from "@/client/lib/content-i18n";
import { useEntryForm } from "@/client/hooks/use-entry-form";
import { ActionsMenu } from "@/client/components/actions-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/client/components/ui/dropdown-menu";
import { errorCode } from "@/shared/errors";
import { folderSearch } from "@/client/lib/entry-tree";
import config from "@/client/lib/config";
import { preload, queryClient } from "@/client/lib/query-client";
import {
  collectionDescription,
  collectionLabel,
  entryLabel,
  isSingleton,
} from "@/client/lib/collections";
import {
  asEntryFormat,
  entryFilePath,
  entryTitle,
  isDataFormat,
  type EntryContent,
  type EntryFormat,
} from "@/shared/types";
import { Skeleton } from "@/client/components/ui/skeleton";

export const Route = createFileRoute("/collections/$collection/$entry")({
  component: EntryRoute,
  // `new` carries the format of an entry that does not exist yet: the editor
  // holds it as a draft and the first save creates it.
  validateSearch: (search: Record<string, unknown>): { new?: EntryFormat } => {
    const format = typeof search.new === "string" ? asEntryFormat(search.new) : null;

    return format ? { new: format } : {};
  },
  loaderDeps: ({ search }) => ({ isNew: search.new !== undefined }),
  loader: async ({ params: { collection, entry }, deps: { isNew } }) => {
    await Promise.all([
      preload(entriesQuery(collection)),
      !isNew && preload(entryQuery(collection, entry)),
    ]);

    const { error } = queryClient.getQueryState(entryQuery(collection, entry).queryKey) ?? {};

    // An id the collection does not have is a page that does not exist.
    if (!isNew && errorCode(error) === "notFound") throw notFound();
  },
  pendingComponent: EntrySkeleton,
});

const entryKey = (collection: string, entry: string) => `${collection}/${entry}`;

function EntrySkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-64 rounded-2xl" />
    </div>
  );
}

/** Keyed by the entry, so its editor starts from that entry's content in the first frame. */
function EntryRoute() {
  const { collection, entry } = Route.useParams();

  return <EntryEditor key={entryKey(collection, entry)} />;
}

function EntryEditor() {
  const { t } = useTranslation();
  const { collection, entry: entryId } = Route.useParams();
  const { new: newFormat } = Route.useSearch();
  const isNew = newFormat !== undefined;
  const newTitle = useLocation({ select: ({ state }) => state.title });
  const navigate = useNavigate();
  const { data: entry, error } = useEntry(collection, isNew ? undefined : entryId);
  const { data: entries } = useEntries(collection);
  const deleteMutation = useOperation("deleteEntry");
  const renameMutation = useOperation("renameEntry");
  const duplicateMutation = useOperation("duplicateEntry");

  const meta = config.collections[collection];
  const singleton = isSingleton(collection);
  const shape = objectShape(meta?.schema);
  const form = entryKey(collection, entryId);
  const label = entryLabel(entryId, entryTitle(entry?.data, meta));
  const bodyRef = useRef<BodyHandle>(null);
  const [dropSession, setDropSession] = useState(0);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showRename, setShowRename] = useState(false);
  const [showDuplicate, setShowDuplicate] = useState(false);
  const [isSource, setSource] = useState(false);
  const isUploading = usePageStore((state) => state.isUploading);
  const deleteCheck = useReferenceCheck(
    showDeleteConfirm ? { collection, id: entryId } : null,
    "delete",
  );
  const renameCheck = useReferenceCheck(showRename ? { collection, id: entryId } : null, "rename");

  const entryIds = (entries ?? []).map((e) => e.id);
  const i18n = useCollectionI18n(collection, entries);
  const { locale: entryLocale, slug } = splitLocale(entryId, i18n?.locales ?? []);

  const isDirty = useUnsavedChanges();
  // A draft can be saved untouched, since saving is what creates it.
  const canSave = isNew || isDirty;
  const { load, save, saving, format, baselineVersion, run } = useEntryForm({
    collection,
    id: entryId,
    form,
    shape,
    label,
    entry,
    newFormat,
    newTitle,
    dirty: isDirty,
    onLoad: ({ body }) => bodyRef.current?.open(body),
  });

  // A layout effect like the form's, or the closing editor's would run after the next one opened.
  useLayoutEffect(() => () => resetForms(), [form]);

  // Leaving the page drops the history, so unsaved changes are confirmed first.
  const blocker = useUnsavedChangesBlocker(isDirty);

  // Starts the edit over from `stored`, with a history of its own.
  const restore = (stored: EntryContent) => {
    // Cleared first, so loading has no history to rebase.
    clearHistory();
    setDropSession((session) => session + 1);
    load(stored);
  };

  const handleSave = (afterSave?: () => void) => {
    const body = bodyRef.current?.save();

    save({
      body: body?.value,
      onSuccess: () => {
        body?.commit();
        afterSave?.();

        if (isNew) {
          void navigate({
            to: "/collections/$collection/$entry",
            params: { collection, entry: entryId },
            search: {},
            replace: true,
            ignoreBlocker: true,
          });
        }
      },
    });
  };

  // Back to the folder the entry is in.
  const leave = (replace: boolean) =>
    void navigate({
      to: "/collections/$collection",
      params: { collection },
      search: folderSearch(entryId),
      replace,
      ignoreBlocker: true,
    });

  const handleCancel = () => {
    if (isNew) {
      leave(true);

      return;
    }

    if (entry) restore(entry);
  };

  const handleDelete = () => {
    void run(
      deleteMutation,
      { collection, id: entryId, expectedVersion: baselineVersion.current },
      {
        messages: {
          loading: t(($) => $.common.deleting),
          success: t(($) => $.collection.entryDeleted),
        },
        onSuccess: () => {
          setShowDeleteConfirm(false);
          leave(false);
        },
      },
    );
  };

  // Rename and duplicate operate on the stored entry and land on the new id.
  const openMoved = (newId: string) => {
    setShowRename(false);
    setShowDuplicate(false);
    void navigate({
      to: "/collections/$collection/$entry",
      params: { collection, entry: newId },
      ignoreBlocker: true,
    });
  };

  const handleRename = (newId: string) => {
    void run(
      renameMutation,
      { collection, id: entryId, newId, expectedVersion: baselineVersion.current },
      {
        messages: {
          loading: t(($) => $.common.renaming),
          success: t(($) => $.entry.entryRenamed),
        },
        onSuccess: () => openMoved(newId),
      },
    );
  };

  const duplicateTo = (newId: string, success: string) => {
    void run(
      duplicateMutation,
      { collection, id: entryId, newId },
      {
        messages: { loading: t(($) => $.common.duplicating), success },
        onSuccess: () => openMoved(newId),
      },
    );
  };

  const createTranslation = (id: string) => {
    const file = meta?.fixedEntries?.find((entry) => entry.id === id);

    if (file?.required) {
      void navigate({
        to: "/collections/$collection/$entry",
        params: { collection, entry: id },
        search: { new: file.format },
      });

      return;
    }

    duplicateTo(
      id,
      t(($) => $.i18n.translationCreated),
    );
  };

  const failure = error && (
    <ErrorBanner>{t(($) => $.entry.failedLoad, { message: error.message })}</ErrorBanner>
  );

  // Only an entry that never loaded is replaced by its error, a failed refetch leaves the edits be.
  if (failure && !entry) return failure;

  if (!format) return <EntrySkeleton />;

  // A new entry is written where the id puts it, an existing one stays in its file.
  const contentFilePath = entry?.path ?? (meta && entryFilePath(meta, entryId, format));
  const hasBody = !isDataFormat(format);
  const canManage = !isNew && !meta?.fixedEntries;

  return (
    <EntryContext value={contentFilePath}>
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          title={singleton ? collectionLabel(collection) : label}
          description={singleton ? collectionDescription(collection) : undefined}
          actions={
            <>
              <HistoryControls />
              <SaveActions
                dirty={canSave}
                saving={saving || isUploading}
                onCancel={handleCancel}
                onSave={handleSave}
                shortcut="page"
              />
              {(canManage || hasBody) && (
                <ActionsMenu>
                  {hasBody && (
                    <DropdownMenuItem
                      onClick={() => bodyRef.current?.toggleSource()}
                      // An image on its way has its place among the blocks.
                      disabled={!isSource && isUploading}
                    >
                      {isSource ? t(($) => $.editors.editVisually) : t(($) => $.editors.editSource)}
                    </DropdownMenuItem>
                  )}
                  {hasBody && canManage && <DropdownMenuSeparator />}
                  {canManage && (
                    <>
                      <DropdownMenuItem
                        onClick={() => setShowRename(true)}
                        disabled={isDirty || renameMutation.isPending}
                      >
                        {t(($) => $.common.rename)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setShowDuplicate(true)}
                        disabled={isDirty || duplicateMutation.isPending}
                      >
                        {t(($) => $.entry.duplicate)}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => setShowDeleteConfirm(true)}
                        disabled={deleteMutation.isPending}
                      >
                        {t(($) => $.common.delete)}
                      </DropdownMenuItem>
                    </>
                  )}
                </ActionsMenu>
              )}
            </>
          }
        >
          {i18n && entryLocale && (
            <LocaleTabs
              collection={collection}
              tabs={i18n.translations(slug).map(({ locale, id, exists }) => ({
                locale,
                entry: id,
                exists,
              }))}
              active={entryLocale}
              canCreate={!isNew && !isDirty && !duplicateMutation.isPending}
              onCreate={createTranslation}
            />
          )}
        </PageHeader>

        <BlockDragProvider>
          {/* Edits made while saving stay unsaved, so the focus stays where it is. */}
          <div aria-busy={saving} className="flex min-h-0 flex-1 gap-6">
            {/* Padded, so scrolling does not cut off the focus ring of a control, and followed by
                space, so what is at the end comes out from under the inspector as a drawer. */}
            <div className="-m-1 min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto p-1 in-[body:has([data-slot=drawer-content])]:scroll-pb-[55dvh] in-[body:has([data-slot=drawer-content])]:after:block in-[body:has([data-slot=drawer-content])]:after:h-[55dvh]">
              {failure}
              {shape && <EntryFields form={form} />}
              {hasBody && (
                <Body
                  ref={bodyRef}
                  format={format}
                  dropSession={dropSession}
                  onSourceChange={setSource}
                />
              )}
            </div>
            <InspectorPanel />
          </div>
        </BlockDragProvider>

        <ReferenceConfirmDialog
          check={deleteCheck}
          isPending={deleteMutation.isPending}
          onConfirm={handleDelete}
          onCancel={() => setShowDeleteConfirm(false)}
        />

        <EntryIdDialog
          open={showRename}
          title={t(($) => $.entry.renameEntry)}
          confirmLabel={t(($) => $.common.rename)}
          initialValue={entryId}
          requireChange
          existingIds={entryIds}
          pendingLabel={t(($) => $.common.renaming)}
          isPending={renameMutation.isPending}
          disabled={!renameCheck.ready}
          onSubmit={handleRename}
          onCancel={() => setShowRename(false)}
        >
          <ReferenceSummary check={renameCheck} />
        </EntryIdDialog>

        <EntryIdDialog
          open={showDuplicate}
          title={t(($) => $.entry.duplicateEntry)}
          confirmLabel={t(($) => $.entry.duplicate)}
          initialValue={`${entryId}-copy`}
          existingIds={entryIds}
          pendingLabel={t(($) => $.common.duplicating)}
          isPending={duplicateMutation.isPending}
          onSubmit={(newId) =>
            duplicateTo(
              newId,
              t(($) => $.entry.entryDuplicated),
            )
          }
          onCancel={() => setShowDuplicate(false)}
        />

        <UnsavedChangesDialog blocker={blocker} />
      </div>
    </EntryContext>
  );
}
