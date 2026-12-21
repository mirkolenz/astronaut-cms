import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { queryClient } from "@/client/lib/query-client";
import { entryQuery, useSaveEntry } from "@/client/queries/use-entries";
import { sameJson } from "@/shared/json";
import { getForm, markSaved, openForm, showErrors } from "@/client/stores/form-store";
import { schemaDefaults } from "@/shared/collection-schema";
import type { FieldSchema } from "@/shared/field-schema";
import type { EntryContent, EntryFormat } from "@/shared/types";

export const NO_FIELDS: Record<string, FieldSchema> = {};

interface EntryFormOptions {
  collection: string;
  id: string;
  form: string;
  shape: Record<string, FieldSchema> | undefined;
  label: string;
  /** The stored entry, which a draft has none of. */
  entry: EntryContent | undefined;
  /** Supplying a format opens a draft with the schema defaults. */
  newFormat?: EntryFormat;
  /** Whether there are edits, which the stored entry then does not replace. */
  dirty: boolean;
  /** Whether other entries share the version, as in a file collection. */
  shared?: boolean;
  /** Takes what the entry holds besides its fields, such as its body, as it loads. */
  onLoad?: (entry: EntryContent) => void;
}

/** The form of an entry, filled from the stored entry or the defaults and tracking the version it was based on. */
export function useEntryForm({
  collection,
  id,
  form,
  shape,
  label,
  entry,
  newFormat,
  dirty,
  shared = false,
  onLoad,
}: EntryFormOptions) {
  const { t } = useTranslation();
  const run = useRunMutation("entry");
  const mutation = useSaveEntry(collection, id);
  const draft = newFormat !== undefined;
  const format = newFormat ?? entry?.format;
  const fields = shape ?? NO_FIELDS;
  const baselineVersion = useRef<string | undefined>(undefined);

  const load = (stored: EntryContent) => {
    openForm(form, { values: stored.data, shape: fields, label });
    baselineVersion.current = stored.version;
    onLoad?.(stored);
  };

  // Layout effects, so the fields are filled before the first paint.
  useLayoutEffect(() => {
    if (draft) openForm(form, { values: schemaDefaults(fields), shape: fields, label });
  }, [form, draft, fields, label]);

  useLayoutEffect(() => {
    if (!entry) return;

    if (!dirty) {
      load(entry);

      return;
    }

    // A sibling changed the container, but this entry still matches the data
    // the edit began from. The next save may use the container's new version.
    if (shared && sameJson(entry.data, getForm(form)?.saved))
      baselineVersion.current = entry.version;
  }, [entry, dirty, form, fields, label]);

  const save = ({
    body = entry?.body ?? "",
    onSuccess,
    onReload,
  }: {
    body?: string;
    onSuccess?: () => void;
    onReload?: (stored: EntryContent) => void;
  }) => {
    if (!format) return;

    const data = getForm(form)?.values ?? {};
    const query = entryQuery(collection, id);

    run(
      mutation,
      { data, body, format, createOnly: draft, expectedVersion: baselineVersion.current },
      {
        messages: {
          loading: t(($) => $.common.saving),
          success: draft ? t(($) => $.collection.entryCreated) : t(($) => $.entry.changesSaved),
        },
        onValidation: (issues) => showErrors(form, issues, data),
        reload: onReload && {
          queryKey: query.queryKey,
          load: () => queryClient.fetchQuery(query).then((stored) => () => onReload(stored)),
        },
        onSuccess: ({ version }) => {
          baselineVersion.current = version;
          markSaved(form, data);
          onSuccess?.();
        },
      },
    );
  };

  return { load, save, saving: mutation.isPending, format, baselineVersion, run };
}
