import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { sourceQuery, useSaveSource, useSource } from "@/client/queries/use-entries";
import { setBodyDirty } from "@/client/stores/form-store";
import {
  UnsavedChangesDialog,
  useUnsavedChangesBlocker,
} from "@/client/components/unsaved-changes-dialog";
import { ErrorBanner } from "@/client/components/error-banner";
import { PageHeader } from "@/client/components/page-header";
import { SaveActions } from "@/client/components/save-actions";
import { toastError } from "@/client/components/toast";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { collectionDescription, collectionLabel } from "@/client/lib/collections";
import { queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import { errorCode, errorMessage } from "@/shared/errors";
import type { SourceContent } from "@/shared/types";
import { Skeleton } from "@/client/components/ui/skeleton";
import { Textarea } from "@/client/components/ui/textarea";

/** The file of a source collection, edited as plain text and saved whole. */
export function SourceCollectionEditor({ collection }: { collection: string }) {
  const { t } = useTranslation();
  const run = useRunMutation("source");
  const { data: source, error } = useSource(collection);
  const saveMutation = useSaveSource(collection);
  // The file as the edit is based on it, whose version the next save has to carry.
  const [base, setBase] = useState(source);
  const [text, setText] = useState(source?.content ?? "");
  const dirty = base !== undefined && text !== base.content;

  const restore = (stored: SourceContent) => {
    setBase(stored);
    setText(stored.content);
  };

  // What the server holds replaces the text only while it has no edits, as an entry's form does.
  if (source && source !== base && !dirty) restore(source);

  // The changeset actions warn of unsaved edits, which these are too.
  useLayoutEffect(() => {
    setBodyDirty(dirty);

    return () => setBodyDirty(false);
  }, [dirty]);

  // Leaving the page drops the edits, so they are confirmed first.
  const blocker = useUnsavedChangesBlocker(dirty);

  const handleSave = () => {
    if (!base) return;

    const content = text;

    run(
      saveMutation,
      { content, expectedVersion: base.version },
      {
        success: t(($) => $.entry.changesSaved),
        onSuccess: ({ version }) =>
          setBase({ path: base.path, content, ...(version && { version }) }),
        // The edit was made against a version since replaced, which is offered to load instead.
        onError: (failed) => {
          if (errorCode(failed) !== "staleVersion") return undefined;

          void queryClient.invalidateQueries({ queryKey: cmsKeys.source(collection) });

          return {
            label: t(($) => $.entry.reload),
            onClick: () =>
              void queryClient
                .fetchQuery(sourceQuery(collection))
                .then(restore, (reload: unknown) => toastError(errorMessage(reload))),
          };
        },
      },
    );
  };

  const failure = error && (
    <ErrorBanner className="mb-4 shrink-0">
      {t(($) => $.source.failedLoad, { message: error.message })}
    </ErrorBanner>
  );

  // Only a file that never loaded is replaced by its error, a failed refetch leaves the edits be.
  if (!base) return failure || <Skeleton className="h-64 rounded-lg" />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={collectionLabel(collection)}
        description={`${collectionDescription(collection)} · ${base.path}`}
        actions={
          <SaveActions
            dirty={dirty}
            saving={saveMutation.isPending}
            onCancel={() => setText(base.content)}
            onSave={handleSave}
            shortcut="page"
          />
        }
      />
      {failure}
      {/* Edits made while saving stay unsaved, so the focus stays where it is. */}
      <Textarea
        aria-label={collectionLabel(collection)}
        aria-busy={saveMutation.isPending}
        value={text}
        onChange={(event) => setText(event.target.value)}
        spellCheck={false}
        className="min-h-0 flex-1 resize-none font-mono field-sizing-fixed"
      />
      <UnsavedChangesDialog blocker={blocker} />
    </div>
  );
}
