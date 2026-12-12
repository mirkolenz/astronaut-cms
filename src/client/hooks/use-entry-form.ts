import { useLayoutEffect, useRef } from "react";
import { sameJson } from "@/shared/json";
import { getForm, markSaved, openForm, type FormValues } from "@/client/stores/form-store";
import { schemaDefaults } from "@/shared/collection-schema";
import type { FieldSchema } from "@/shared/field-schema";
import type { EntryContent } from "@/shared/types";

export const NO_FIELDS: Record<string, FieldSchema> = {};

interface EntryFormOptions {
  form: string;
  shape: Record<string, FieldSchema> | undefined;
  label: string;
  /** The stored entry, which a draft has none of. */
  entry: EntryContent | undefined;
  /** Opens with the defaults, saved as nothing yet. */
  draft: boolean;
  /** Whether there are edits, which the stored entry then does not replace. */
  dirty: boolean;
  /** Whether other entries share the version, as in a file collection. */
  shared?: boolean;
  /** Takes what the entry holds besides its fields, such as its body, as it loads. */
  onLoad?: (entry: EntryContent) => void;
}

/** The form of an entry, filled from the stored entry or the defaults and tracking the version it was based on. */
export function useEntryForm({
  form,
  shape,
  label,
  entry,
  draft,
  dirty,
  shared = false,
  onLoad,
}: EntryFormOptions) {
  const fields = shape ?? NO_FIELDS;
  const baselineVersion = useRef<string | undefined>(undefined);
  const baselineData = useRef<FormValues | undefined>(undefined);

  const load = (stored: EntryContent) => {
    openForm(form, { values: stored.data, saved: stored.data, shape: fields, label });
    baselineData.current = stored.data;
    baselineVersion.current = stored.version;
    onLoad?.(stored);
  };

  // Layout effects, so the fields are filled before the first paint.
  useLayoutEffect(() => {
    if (draft)
      openForm(form, { values: schemaDefaults(fields), saved: null, shape: fields, label });
  }, [form, draft, fields, label]);

  useLayoutEffect(() => {
    if (!entry) return;

    if (!dirty) {
      load(entry);

      return;
    }

    // A sibling changed the container, but this entry still matches the data
    // the edit began from. The next save may use the container's new version.
    if (shared && sameJson(entry.data, baselineData.current))
      baselineVersion.current = entry.version;
  }, [entry, dirty, form, fields, label]);

  return {
    load,
    /** The version the edit was made against, so a save cannot silently discard a newer one. */
    baselineVersion,
    /** The values of the form, to save. */
    values: () => getForm(form)?.values ?? {},
    /** Takes a save as the new baseline. */
    commit: (version: string | undefined, values: FormValues) => {
      baselineVersion.current = version;
      markSaved(form, values);
    },
  };
}
