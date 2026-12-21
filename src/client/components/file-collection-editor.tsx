import { useLayoutEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FileText, Trash2 } from "lucide-react";
import { ItemTitle } from "@/client/components/ui/item";
import { CollapsibleItem } from "@/client/components/collapsible-item";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";
import {
  useEntry,
  useDeleteEntry,
  useReorderEntries,
  useFileLayout,
} from "@/client/queries/use-entries";
import { EntryFields } from "@/client/components/editors/field-inspector";
import { InspectorPanel } from "@/client/components/editors/component-inspector";
import { HistoryControls } from "@/client/components/editors/history-controls";
import { closeForm, getForm, resetForms } from "@/client/stores/form-store";
import { useFormDirty, usePageStore, useUnsavedChanges } from "@/client/stores/page-store";
import { objectShape, type FieldSchema } from "@/shared/field-schema";
import { dataFormatOf, type EntryFormat, type EntryMeta } from "@/shared/types";
import type { EntryReference } from "@/shared/entry-references";
import { ConfirmDialog } from "@/client/components/confirm-dialog";
import { useReferenceCheck } from "@/client/hooks/use-reference-check";
import { ReferenceConfirmDialog } from "@/client/components/reference-summary";
import {
  UnsavedChangesDialog,
  useUnsavedChangesBlocker,
} from "@/client/components/unsaved-changes-dialog";
import { NewEntryDialog } from "@/client/components/new-entry-dialog";
import { IconButton } from "@/client/components/icon-button";
import { PageHeader } from "@/client/components/page-header";
import { SaveActions, saveOnKey } from "@/client/components/save-actions";
import { SortableList } from "@/client/components/sortable-list";
import { EntryContext } from "@/client/lib/entry-context";
import { arrayMove } from "@/client/lib/arrays";
import { NO_FIELDS, useEntryForm } from "@/client/hooks/use-entry-form";
import { sameJson } from "@/shared/json";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { useWriteError } from "@/client/hooks/use-write-error";
import { collectionDescription, collectionLabel } from "@/client/lib/collections";
import { Button } from "@/client/components/ui/button";
import { Badge } from "@/client/components/ui/badge";
import config from "@/client/lib/config";
import { Skeleton } from "@/client/components/ui/skeleton";
import { toastError } from "@/client/components/toast";
import { ErrorBanner } from "@/client/components/error-banner";

/** An entry to delete, with the version of the file it was read from. */
type DeleteTarget = EntryReference & { expectedVersion?: string };

const formId = (collection: string, id: string, draft: boolean) =>
  `${collection}/${draft ? "draft:" : ""}${id}`;

/** Every entry of a file collection, each edited and saved on a card of its own. */
export function FileCollectionEditor({
  collection,
  entries,
}: {
  collection: string;
  entries: EntryMeta[];
}) {
  const { t } = useTranslation();
  const run = useRunMutation("entry");
  const writeError = useWriteError("entry");
  const meta = config.collections[collection];
  const shape = objectShape(meta?.schema) ?? NO_FIELDS;
  const { data: file } = useFileLayout(collection);
  // Every entry of a file collection lives in the same file, so a relative asset
  // reference in any of them resolves against that one path.
  const contentFilePath = meta?.loaderFileName ?? undefined;
  const format = dataFormatOf(contentFilePath ?? "") ?? "json";
  // Only file order is the editors' to change: any other is derived from the ids or a field.
  const isOrderable = meta?.sort.by === "file";

  const deleteMutation = useDeleteEntry(collection);
  const reorderMutation = useReorderEntries(collection);
  const [expandedEntries, setExpandedEntries] = useState<ReadonlySet<string>>(new Set());
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const deleteCheck = useReferenceCheck(deleteTarget, "delete");
  // A new entry is held here until its first save creates it, so an abandoned
  // one never lands in the file as an empty (schema-invalid) record.
  const [draft, setDraft] = useState<{ id: string; expanded: boolean } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Leaving the page drops the history, so unsaved changes are confirmed first.
  const blocker = useUnsavedChangesBlocker(useUnsavedChanges());

  // Keyed by the collection, so the entries and their history start over with each.
  useLayoutEffect(() => () => resetForms(), []);

  const toggleEntry = (id: string) => {
    setExpandedEntries((prev) => {
      const next = new Set(prev);

      if (next.has(id)) next.delete(id);
      else next.add(id);

      return next;
    });
  };

  const handleMove = async (from: number, to: number) => {
    const ids = arrayMove(
      entries.map((e) => e.id),
      from,
      to,
    );

    try {
      await reorderMutation.mutateAsync({ ids, expectedVersion: file?.version });
    } catch (error) {
      toastError(writeError(error));
    }
  };

  const handleDelete = ({ id, expectedVersion = file?.version }: DeleteTarget) => {
    run(
      deleteMutation,
      { id, expectedVersion },
      {
        messages: {
          loading: t(($) => $.common.deleting),
          success: t(($) => $.collection.entryDeleted),
        },
        onSuccess: () => setDeleteTarget(null),
      },
    );
  };

  // The one way a draft goes away unsaved, asking first once it holds edits.
  const discardDraft = (confirmed = false) => {
    if (!draft) return;

    const form = getForm(formId(collection, draft.id, true));

    if (!confirmed && form && !sameJson(form.values, form.saved)) {
      setConfirmDiscard(true);

      return;
    }

    setConfirmDiscard(false);
    setDraft(null);
  };

  return (
    <EntryContext value={contentFilePath}>
      <div className="flex min-h-0 flex-1 gap-6">
        <div className="-mx-1 min-h-0 min-w-0 flex-1 overflow-auto px-1">
          <PageHeader
            title={collectionLabel(collection)}
            description={`${collectionDescription(collection)} · ${t(($) => $.collection.entries, { count: entries.length })}`}
            actions={
              <>
                <HistoryControls />
                <Button onClick={() => setShowAddDialog(true)} disabled={draft !== null}>
                  {t(($) => $.collection.newEntry)}
                </Button>
              </>
            }
          />

          {entries.length === 0 && !draft && (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FileText />
                </EmptyMedia>
                <EmptyTitle>{t(($) => $.collection.noEntries)}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )}

          <SortableList
            items={entries}
            getKey={(entry) => entry.id}
            label={(entry) => entry.id}
            onMove={isOrderable ? handleMove : undefined}
            disabled={reorderMutation.isPending}
            className="space-y-1"
          >
            {(entry, _, handle) => (
              <FileEntryCard
                collection={collection}
                entryId={entry.id}
                shape={shape}
                expanded={expandedEntries.has(entry.id)}
                handle={handle}
                onToggle={() => toggleEntry(entry.id)}
                onDelete={(expectedVersion) =>
                  setDeleteTarget({ collection, id: entry.id, expectedVersion })
                }
              />
            )}
          </SortableList>

          {draft && (
            <div className="mt-2">
              <FileEntryCard
                key={draft.id}
                collection={collection}
                entryId={draft.id}
                shape={shape}
                newFormat={format}
                expanded={draft.expanded}
                onToggle={() => setDraft({ ...draft, expanded: !draft.expanded })}
                onDelete={() => discardDraft()}
                onCreated={() => {
                  setDraft(null);
                  setExpandedEntries((prev) => new Set(prev).add(draft.id));
                }}
              />
            </div>
          )}

          <NewEntryDialog
            open={showAddDialog}
            collection={collection}
            collectionType="data"
            allowedFormats={[format]}
            existingIds={entries.map((entry) => entry.id)}
            onSubmit={(id) => {
              setShowAddDialog(false);
              setDraft({ id, expanded: true });
            }}
            onCancel={() => setShowAddDialog(false)}
          />

          <ReferenceConfirmDialog
            check={deleteCheck}
            isPending={deleteMutation.isPending}
            onConfirm={handleDelete}
            onCancel={() => setDeleteTarget(null)}
          />

          <ConfirmDialog
            open={confirmDiscard}
            title={t(($) => $.entry.discardDraft)}
            description={t(($) => $.entry.discardDraftMessage, { id: draft?.id ?? "" })}
            confirmLabel={t(($) => $.common.discard)}
            variant="destructive"
            onConfirm={() => discardDraft(true)}
            onCancel={() => setConfirmDiscard(false)}
          />

          <UnsavedChangesDialog blocker={blocker} />
        </div>
        <InspectorPanel />
      </div>
    </EntryContext>
  );
}

function FileEntryCard({
  collection,
  entryId,
  shape,
  newFormat,
  expanded,
  handle,
  onToggle,
  onDelete,
  onCreated,
}: {
  collection: string;
  entryId: string;
  shape: Record<string, FieldSchema>;
  /** File format, needed for a draft that has nothing stored to read it from. */
  newFormat?: EntryFormat;
  expanded: boolean;
  /** The drag handle, for a collection in file order. */
  handle?: ReactNode;
  onToggle: () => void;
  /** Deletes the entry, or discards the draft, which is also what cancelling a draft does. */
  onDelete: (expectedVersion?: string) => void;
  onCreated?: () => void;
}) {
  const { t } = useTranslation();
  const draft = newFormat !== undefined;
  const {
    data: entry,
    isLoading,
    error,
  } = useEntry(collection, draft ? undefined : entryId, expanded);
  const form = formId(collection, entryId, draft);
  const isDirty = useFormDirty(form);
  const { load, baselineVersion, save, saving } = useEntryForm({
    collection,
    id: entryId,
    form,
    shape,
    label: entryId,
    entry,
    newFormat,
    dirty: isDirty,
    shared: true,
  });

  useLayoutEffect(() => () => closeForm(form), [form]);

  const creating = draft && saving;

  useLayoutEffect(() => {
    if (!creating) return;

    usePageStore.setState({ creating: form });

    return () => usePageStore.setState({ creating: undefined });
  }, [creating, form]);

  const handleCancel = () => {
    if (draft) onDelete();
    else if (entry) load(entry);
  };

  // A draft can be saved untouched, since saving is what creates it.
  const actions = { dirty: draft || isDirty, saving, onSave: () => save({ onSuccess: onCreated }) };

  return (
    <CollapsibleItem
      inert={creating}
      open={expanded}
      onOpenChange={onToggle}
      handle={handle}
      onKeyDown={(event) => saveOnKey(event, actions)}
      label={
        <ItemTitle>
          {entryId}
          {isDirty && <Badge variant="outline">{t(($) => $.entry.modified)}</Badge>}
        </ItemTitle>
      }
      actions={
        <IconButton
          label={draft ? t(($) => $.common.discard) : t(($) => $.entry.deleteEntry)}
          className="text-muted-foreground hover:text-destructive"
          onClick={() => onDelete(baselineVersion.current)}
        >
          <Trash2 />
        </IconButton>
      }
    >
      <div aria-busy={saving} className="space-y-6 pb-1">
        {error && !entry ? (
          <ErrorBanner>{t(($) => $.entry.failedLoad, { message: error.message })}</ErrorBanner>
        ) : isLoading ? (
          <Skeleton className="h-24" />
        ) : (
          <>
            <EntryFields form={form} />
            {Object.keys(shape).length === 0 && (
              <p className="text-sm text-muted-foreground">{t(($) => $.entry.noSchemaShort)}</p>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <SaveActions {...actions} onCancel={handleCancel} shortcut="none" />
        </div>
      </div>
    </CollapsibleItem>
  );
}
