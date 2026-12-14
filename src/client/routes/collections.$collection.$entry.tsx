import { useState, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { createFileRoute, notFound, useNavigate } from "@tanstack/react-router";
import { basename } from "pathe";
import {
  entriesQuery,
  entryQuery,
  useEntries,
  useEntry,
  useSaveEntry,
  useDeleteEntry,
  useRenameEntry,
  useDuplicateEntry,
} from "@/client/queries/use-entries";
import { EntryFields } from "@/client/components/editors/field-inspector";
import { objectShape } from "@/shared/field-schema";
import { MdxEditor, type MdxEditorHandle } from "@/client/components/editors/mdx-editor";
import { InspectorPanel } from "@/client/components/editors/component-inspector";
import { HistoryControls } from "@/client/components/editors/history-controls";
import {
  clearHistory,
  resetForms,
  setBodyDirty,
  showErrors,
  useFormDirty,
} from "@/client/stores/form-store";
import { ContentValidationError } from "@/shared/diagnostics";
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
import { DATA_FORMATS, entryFilePath } from "@/shared/types";
import { EntryContext } from "@/client/lib/entry-context";
import { splitLocale } from "@/shared/i18n";
import { useCollectionI18n } from "@/client/lib/content-i18n";
import { useEntryForm } from "@/client/hooks/use-entry-form";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { ActionsMenu } from "@/client/components/actions-menu";
import { toastError } from "@/client/components/toast";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/client/components/ui/dropdown-menu";
import { errorCode, errorMessage } from "@/shared/errors";
import { folderSearch } from "@/client/lib/entry-tree";
import config from "@/client/lib/config";
import { preload, queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import { collectionDescription, collectionLabel, isSingleton } from "@/client/lib/collections";
import { asEntryFormat, type EntryContent, type EntryFormat } from "@/shared/types";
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
      <Skeleton className="h-64 rounded-lg" />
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
  const navigate = useNavigate();
  const run = useRunMutation("entry");
  const { data: entry, error } = useEntry(collection, entryId, { enabled: !isNew });
  const { data: entries } = useEntries(collection);
  const saveMutation = useSaveEntry(collection, entryId);
  const deleteMutation = useDeleteEntry(collection);
  const renameMutation = useRenameEntry(collection);
  const duplicateMutation = useDuplicateEntry(collection);

  const meta = config.collections[collection];
  const singleton = isSingleton(collection);
  const shape = objectShape(meta?.schema);
  const format = entry?.format ?? newFormat;
  const form = entryKey(collection, entryId);
  const label = basename(entryId);
  const [editBody, setEditBody] = useState(entry?.body ?? "");
  const [savedBody, setSavedBody] = useState(editBody);
  // An edit inside a component reaches `editBody` only once its editor is left.
  const [bodyPending, setBodyPending] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showRename, setShowRename] = useState(false);
  const [showDuplicate, setShowDuplicate] = useState(false);
  const deleteCheck = useReferenceCheck(
    showDeleteConfirm ? { collection, id: entryId } : null,
    "delete",
  );
  const renameCheck = useReferenceCheck(showRename ? { collection, id: entryId } : null, "rename");

  const entryIds = (entries ?? []).map((e) => e.id);
  const i18n = useCollectionI18n(collection, entries);
  const { locale: entryLocale, slug } = splitLocale(entryId, i18n?.locales ?? []);

  const bodyDirty = bodyPending || editBody !== savedBody;
  const isDirty = useFormDirty(form) || bodyDirty;
  // A draft can be saved untouched, since saving is what creates it.
  const canSave = isNew || isDirty;
  const { load, baselineVersion, values, commit } = useEntryForm({
    form,
    shape,
    label,
    entry,
    draft: isNew,
    dirty: isDirty,
    onLoad: (stored) => {
      setEditBody(stored.body);
      setSavedBody(stored.body);
      setBodyPending(false);
    },
  });

  // A layout effect like the form's, or the closing editor's would run after the next one opened.
  useLayoutEffect(() => () => resetForms(), [form]);

  // The changeset actions warn of unsaved edits, which the body's are too.
  useLayoutEffect(() => setBodyDirty(bodyDirty), [bodyDirty]);

  // Leaving the page drops the history, so unsaved changes are confirmed first.
  const blocker = useUnsavedChangesBlocker(isDirty);

  const bodyRef = useRef<MdxEditorHandle>(null);

  const [editorKey, setEditorKey] = useState(0);

  // Starts the edit over from `stored`, with an editor and a history of its own.
  const restore = (stored: EntryContent) => {
    // Cleared first, so loading has no history to rebase.
    clearHistory();
    load(stored);
    setEditorKey((k) => k + 1);
  };

  const handleSave = () => {
    // Read from the editor, which holds an edit inside a component before `editBody` does.
    const body = bodyRef.current?.flush() ?? editBody;
    const data = values();

    if (!format) return;

    run(
      saveMutation,
      // The version this edit was made against, so a save cannot silently
      // discard one that landed while the editor was open. A new entry has none:
      // there is nothing yet for it to have been based on.
      { data, body, format, createOnly: isNew, expectedVersion: baselineVersion.current },
      {
        success: isNew ? t(($) => $.collection.entryCreated) : t(($) => $.entry.changesSaved),
        // The edit was made against a version since replaced, which is offered to load instead.
        onError: (error) => {
          if (error instanceof ContentValidationError) showErrors(form, error.diagnostics);

          if (errorCode(error) !== "staleVersion") return undefined;

          void queryClient.invalidateQueries({ queryKey: cmsKeys.entry(collection, entryId) });

          return {
            label: t(($) => $.entry.reload),
            onClick: () =>
              void queryClient
                .fetchQuery(entryQuery(collection, entryId))
                .then(restore, (failed: unknown) => toastError(errorMessage(failed))),
          };
        },
        onSuccess: ({ version }) => {
          commit(version, data);
          setSavedBody(body);
          setBodyPending(false);

          // The draft is now a stored entry: drop the flag so the editor loads it.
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
      },
    );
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
    run(
      deleteMutation,
      { id: entryId, expectedVersion: baselineVersion.current },
      {
        success: t(($) => $.collection.entryDeleted),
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
    run(
      renameMutation,
      { oldId: entryId, newId, expectedVersion: baselineVersion.current },
      { success: t(($) => $.entry.entryRenamed), onSuccess: () => openMoved(newId) },
    );
  };

  const duplicateTo = (newId: string, success: string) => {
    run(
      duplicateMutation,
      { sourceId: entryId, newId },
      { success, onSuccess: () => openMoved(newId) },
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

  const handleBodyChange = (value: string) => {
    setEditBody(value);
    setBodyPending(false);
  };

  const failure = error && (
    <ErrorBanner>{t(($) => $.entry.failedLoad, { message: error.message })}</ErrorBanner>
  );

  // Only an entry that never loaded is replaced by its error, a failed refetch leaves the edits be.
  if (failure && !entry) return failure;

  if (!format) return <EntrySkeleton />;

  // A new entry is written where the id puts it, an existing one stays in its file.
  const contentFilePath = entry?.path ?? (meta && entryFilePath(meta, entryId, format));

  return (
    <EntryContext value={contentFilePath}>
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          title={
            <>
              {singleton ? collectionLabel(collection) : label}
              <span className="ml-2 text-sm font-normal text-muted-foreground">.{format}</span>
            </>
          }
          description={singleton ? collectionDescription(collection) : undefined}
          actions={
            <>
              <HistoryControls />
              <SaveActions
                dirty={canSave}
                canCancel={isNew || isDirty}
                saving={saveMutation.isPending}
                onCancel={handleCancel}
                onSave={handleSave}
                shortcut="page"
              />
              {!isNew && !meta?.fixedEntries && (
                <ActionsMenu>
                  <DropdownMenuItem
                    onSelect={() => setShowRename(true)}
                    disabled={isDirty || renameMutation.isPending}
                  >
                    {t(($) => $.common.rename)}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => setShowDuplicate(true)}
                    disabled={isDirty || duplicateMutation.isPending}
                  >
                    {t(($) => $.entry.duplicate)}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => setShowDeleteConfirm(true)}
                    disabled={deleteMutation.isPending}
                  >
                    {t(($) => $.common.delete)}
                  </DropdownMenuItem>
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

        {/* Edits made while saving stay unsaved, so the focus stays where it is. */}
        <div aria-busy={saveMutation.isPending} className="flex min-h-0 flex-1 gap-6">
          <div className="min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto">
            {failure}
            {shape && <EntryFields form={form} />}
            {!DATA_FORMATS.some((dataFormat) => dataFormat === format) && (
              <MdxEditor
                // Each entry has an editor, and a history, of its own.
                key={`${form}/${editorKey}`}
                ref={bodyRef}
                markdown={editBody}
                onChange={handleBodyChange}
                onDirty={() => setBodyPending(true)}
                // Markdoc bodies are plain Markdown to the editor.
                format={format === "mdx" ? "mdx" : "md"}
              />
            )}
          </div>
          <InspectorPanel />
        </div>

        <ReferenceConfirmDialog
          check={deleteCheck}
          title={t(($) => $.entry.deleteEntry)}
          message={t(
            ($) =>
              config.capabilities.publish
                ? $.entry.deleteEntryOnPublish
                : $.entry.deleteEntryMessage,
            { id: entryId },
          )}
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
