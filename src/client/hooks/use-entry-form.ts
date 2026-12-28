import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { useSaveEntry } from "@/client/queries/use-entries";
import { sameJson } from "@/shared/json";
import { config } from "@/client/lib/config";
import { getForm, markSaved, openForm, setField, showErrors } from "@/client/stores/form-store";
import type { FormValues } from "@/client/stores/page-store";
import { schemaDefaults } from "@/shared/collection-schema";
import type { FieldSchema } from "@/shared/field-schema";
import type { EntryContent, EntryFormat } from "@/shared/types";

export const NO_FIELDS: Record<string, FieldSchema> = {};

/** What a form takes of a stored entry, which a draft can start over from too. */
export type StoredEntry = Pick<EntryContent, "data" | "body" | "version">;

interface EntryFormOptions {
  collection: string;
  id: string;
  form: string;
  shape: Record<string, FieldSchema> | undefined;
  /** The stored entry, which a draft has none of. */
  entry: EntryContent | undefined;
  /** Supplying a format opens a draft with the schema defaults. */
  newFormat?: EntryFormat;
  /** The title the draft starts with, in the collection's title field. */
  newTitle?: string;
  /** What else the draft starts with. */
  newData?: FormValues;
  /** Whether there are edits, which the stored entry then does not replace. */
  dirty: boolean;
  /** Whether other entries share the version, as in a file collection. */
  shared?: boolean;
  /** Takes what the entry holds besides its fields, such as its body, as it loads. */
  onLoad?: (entry: StoredEntry) => void;
}

/** The form of an entry, filled from the stored entry or the defaults and tracking the version it was based on. */
export function useEntryForm({
  collection,
  id,
  form,
  shape,
  entry,
  newFormat,
  newTitle,
  newData,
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
  // Null for a draft, and unset until the entry is loaded.
  const baselineVersion = useRef<string | null | undefined>(draft ? null : undefined);

  const load = (stored: StoredEntry) => {
    openForm(form, { values: stored.data, shape: fields });
    baselineVersion.current = stored.version;
    onLoad?.(stored);
  };

  // Layout effects, so the fields are filled before the first paint.
  useLayoutEffect(() => {
    if (!draft) return;

    openForm(form, { values: { ...newData, ...schemaDefaults(fields) }, shape: fields });
    const { titleField, titleLocale } = config.collections[collection] ?? {};

    // A localized title starts out in the default language.
    if (newTitle && titleField)
      setField(form, titleField, titleLocale ? { [titleLocale]: newTitle } : newTitle);
  }, [form, draft, fields, collection, newTitle, newData]);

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
  }, [entry, dirty, form, fields]);

  const save = ({
    body = entry?.body ?? "",
    onSuccess,
  }: {
    body?: string;
    onSuccess?: () => void;
  }) => {
    const expectedVersion = baselineVersion.current;

    if (!format || expectedVersion === undefined) return;

    const data = getForm(form)?.values ?? {};

    void run(
      mutation,
      { data, body, format, expectedVersion },
      {
        messages: {
          loading: t(($) => $.common.saving),
          success: draft ? t(($) => $.collection.entryCreated) : t(($) => $.entry.changesSaved),
        },
        onValidation: (issues) => showErrors(form, issues, data),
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
