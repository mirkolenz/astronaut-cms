import { useLayoutEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FileText, Trash2 } from "lucide-react";
import { CollapsibleContent } from "@/client/components/ui/collapsible";
import { ItemActions, ItemTitle } from "@/client/components/ui/item";
import { CollapsibleItem } from "@/client/components/collapsible-item";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";
import {
  useEntry,
  useSaveEntry,
  useDeleteEntry,
  useFileLayout,
} from "@/client/queries/use-entries";
import { EntryFields } from "@/client/components/editors/field-inspector";
import { InspectorPanel } from "@/client/components/editors/component-inspector";
import { HistoryControls } from "@/client/components/editors/history-controls";
import {
  closeForm,
  getForm,
  resetForms,
  showErrors,
  useUnsavedChanges,
  useFormDirty,
} from "@/client/stores/form-store";
import { objectShape, type FieldSchema } from "@/shared/field-schema";
import { ContentValidationError } from "@/shared/diagnostics";
import { schemaDefaults } from "@/shared/collection-schema";
import { asEntryFormat, type EntryFormat, type EntryMeta } from "@/shared/types";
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
import { useOperation } from "@/client/hooks/use-operation";
import { NO_FIELDS, useEntryForm } from "@/client/hooks/use-entry-form";
import { sameJson } from "@/shared/json";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { collectionDescription, collectionLabel } from "@/client/lib/collections";
import { getFileExtension } from "@/shared/paths";
import { Button } from "@/client/components/ui/button";
import { Badge } from "@/client/components/ui/badge";
import config from "@/client/lib/config";
import { Skeleton } from "@/client/components/ui/skeleton";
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
  const meta = config.collections[collection];
  const shape = objectShape(meta?.schema) ?? NO_FIELDS;
  const format =
    (meta?.loaderFileName && asEntryFormat(getFileExtension(meta.loaderFileName))) || "json";
  const { data: file } = useFileLayout(collection);
  // Every entry of a file collection lives in the same file, so a relative asset
  // reference in any of them resolves against that one path.
  const contentFilePath = meta?.loaderFileName ?? undefined;
  // Only file order is the editors' to change: any other is derived from the ids or a field.
  const isOrderable = meta?.sort.by === "file";

  const deleteMutation = useDeleteEntry(collection);
  const reorderMutation = useOperation("reorderEntries");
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

  const handleMove = (from: number, to: number) => {
    const ids = arrayMove(
      entries.map((e) => e.id),
      from,
      to,
    );

    run(reorderMutation, { collection, ids, expectedVersion: file?.version }, {});
  };

  const handleDelete = ({ id, expectedVersion = file?.version }: DeleteTarget) => {
    run(
      deleteMutation,
      { id, expectedVersion },
      { success: t(($) => $.collection.entryDeleted), onSuccess: () => setDeleteTarget(null) },
    );
  };

  // The one way a draft goes away unsaved, asking first once it holds edits.
  const discardDraft = (confirmed = false) => {
    if (!draft) return;

    const values = getForm(formId(collection, draft.id, true))?.values;

    if (!confirmed && !sameJson(values, schemaDefaults(shape))) {
      setConfirmDiscard(true);

      return;
    }

    setConfirmDiscard(false);
    setDraft(null);
  };

  return (
    <EntryContext value={contentFilePath}>
      <div className="flex min-h-0 flex-1 gap-6">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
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
            className="space-y-2"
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
                format={format}
                draft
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
            title={t(($) => $.entry.deleteEntry)}
            message={t(
              ($) =>
                config.capabilities.publish
                  ? $.entry.deleteEntryOnPublish
                  : $.entry.deleteEntryMessage,
              { id: deleteTarget?.id ?? "" },
            )}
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
  format,
  draft = false,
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
  format?: EntryFormat;
  /** This entry does not exist yet, saving creates it. */
  draft?: boolean;
  expanded: boolean;
  /** The drag handle, for a collection in file order. */
  handle?: ReactNode;
  onToggle: () => void;
  /** Deletes the entry, or discards the draft, which is also what cancelling a draft does. */
  onDelete: (expectedVersion?: string) => void;
  onCreated?: () => void;
}) {
  const { t } = useTranslation();
  const run = useRunMutation("entry");
  const {
    data: entry,
    isLoading,
    error,
  } = useEntry(collection, entryId, {
    enabled: expanded && !draft,
  });
  const saveMutation = useSaveEntry(collection, entryId);
  const form = formId(collection, entryId, draft);
  const isDirty = useFormDirty(form);
  const { load, baselineVersion, values, commit } = useEntryForm({
    form,
    shape,
    label: entryId,
    entry,
    draft,
    dirty: isDirty,
    shared: true,
  });

  useLayoutEffect(() => () => closeForm(form), [form]);

  const handleSave = () => {
    const entryFormat = entry?.format ?? format;
    const data = values();

    if (!entryFormat) return;

    run(
      saveMutation,
      // In a file collection this is the container's version, which every entry
      // in it shares, so the guard covers a sibling saved while this one was open.
      {
        data,
        body: "",
        format: entryFormat,
        createOnly: draft,
        expectedVersion: baselineVersion.current,
      },
      {
        success: draft ? t(($) => $.collection.entryCreated) : t(($) => $.entry.changesSaved),
        onError: (error) => {
          if (error instanceof ContentValidationError) showErrors(form, error.diagnostics);

          return undefined;
        },
        onSuccess: ({ version }) => {
          commit(version, data);
          onCreated?.();
        },
      },
    );
  };

  const handleCancel = () => {
    if (draft) onDelete();
    else if (entry) load(entry);
  };

  // A draft can be saved untouched, since saving is what creates it.
  const save = { dirty: draft || isDirty, saving: saveMutation.isPending, onSave: handleSave };

  return (
    <CollapsibleItem
      open={expanded}
      onOpenChange={onToggle}
      handle={handle}
      onKeyDown={(event) => saveOnKey(event, save)}
      label={
        <ItemTitle>
          {entryId}
          {isDirty && <Badge variant="outline">{t(($) => $.entry.modified)}</Badge>}
        </ItemTitle>
      }
    >
      <ItemActions>
        <IconButton
          label={draft ? t(($) => $.common.discard) : t(($) => $.entry.deleteEntry)}
          className="text-destructive"
          onClick={() => onDelete(baselineVersion.current)}
        >
          <Trash2 />
        </IconButton>
      </ItemActions>
      <CollapsibleContent aria-busy={save.saving} className="basis-full border-t pt-3">
        {error && !entry ? (
          <ErrorBanner>{t(($) => $.entry.failedLoad, { message: error.message })}</ErrorBanner>
        ) : isLoading ? (
          <Skeleton className="h-24" />
        ) : (
          <div className="space-y-3">
            <EntryFields form={form} />
            {Object.keys(shape).length === 0 && (
              <p className="text-sm text-muted-foreground">{t(($) => $.entry.noSchemaShort)}</p>
            )}
          </div>
        )}
        <div className="mt-3 flex justify-end gap-2">
          <SaveActions
            {...save}
            canCancel={draft || isDirty}
            onCancel={handleCancel}
            shortcut="none"
          />
        </div>
      </CollapsibleContent>
    </CollapsibleItem>
  );
}
