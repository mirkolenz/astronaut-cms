import { useId, useState } from "react";
import { usePageStore } from "@/client/stores/page-store";
import { Input } from "@/client/components/ui/input";
import { slugId } from "@/shared/validation";
import { objectShape } from "@/shared/field-schema";
import { toLabel } from "@/shared/labels";
import { useTranslation } from "react-i18next";
import { join } from "pathe";
import { components } from "virtual:astronaut-cms/user-config";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import { collectionLabel } from "@/client/lib/collections";
import config from "@/client/lib/config";
import { localeLabel } from "@/shared/i18n";
import { entryFormats, type CollectionManifestEntry, type EntryFormat } from "@/shared/types";
import { FormDialog } from "@/client/components/form-dialog";
import { OptionSelect } from "@/client/components/option-select";
import { PathForm } from "@/client/components/path-dialog";
import { Field, FieldLabel } from "@/client/components/ui/field";

interface NewEntryDialogProps {
  open: boolean;
  collection: string;
  /** Ids already in the collection, which a new entry may not take. */
  existingIds: readonly string[];
  /** Folder the entry is created in, below any locale, which the typed id is appended to. */
  basePath?: string;
  /** Content languages, when the collection is localized. */
  locales?: string[];
  /** Language preselected in that case, i.e. the one being browsed. */
  locale?: string | null;
  onSubmit: (id: string, format: EntryFormat) => void;
  onCancel: () => void;
}

export function NewEntryDialog({ open, ...props }: NewEntryDialogProps) {
  const col = config.collections[props.collection];

  if (!col) return null;

  return (
    <FormDialog open={open} onCancel={props.onCancel}>
      <NewEntryForm {...props} col={col} />
    </FormDialog>
  );
}

function NewEntryForm({
  collection,
  existingIds,
  basePath,
  locales,
  locale,
  onSubmit,
  onCancel,
  col,
}: Omit<NewEntryDialogProps, "open"> & { col: CollectionManifestEntry }) {
  const { t } = useTranslation();
  const refusal = usePathRefusal();
  const taken = new Set(existingIds);
  const nested = col.loaderType === "glob";
  const [entryLocale, setEntryLocale] = useState(locale ?? "");
  const [title, setTitle] = useState("");
  const [preferred, setPreferred] = useState<EntryFormat | undefined>(
    Object.keys(components).length ? "mdx" : undefined,
  );
  const input = useId();
  const { titleField: key, titleLocale } = col;
  const suggestion = key
    ? slugId(title.trim().replaceAll("/", " ").split(/\s+/).join("-"))
    : undefined;

  // The stored id is `<locale>/<folder>/<name>`, so picking a language here is
  // what puts the file in the right content directory.
  const prefix = [entryLocale, basePath].filter(Boolean).join("/");
  const fullId = (id: string): string => join(prefix, id);
  const formatsFor = (id: string) => entryFormats(col, id && fullId(id));
  const selected = (formats: EntryFormat[]) =>
    preferred && formats.includes(preferred) ? preferred : formats[0];

  return (
    <PathForm
      title={t(($) => $.newEntryDialog.title, { collection: collectionLabel(collection) })}
      label={t(($) => $.newEntryDialog.entryId)}
      placeholder={t(($) => $.newEntryDialog.placeholder)}
      hint={nested ? t(($) => $.validation.nestedCharacters) : t(($) => $.validation.characters)}
      prefix={prefix}
      suggestion={suggestion}
      confirmLabel={t(($) => $.common.create)}
      validate={(id) =>
        refusal.id(id, { nested, slugged: nested }, (value) => taken.has(fullId(value))) ??
        (formatsFor(id).length ? null : t(($) => $.newEntryDialog.noFormat))
      }
      onSubmit={(id) => {
        const format = selected(formatsFor(id));

        if (!format) return;

        usePageStore.setState({
          draftTitle:
            key && title.trim()
              ? {
                  collection,
                  id: fullId(id),
                  key,
                  // A localized title starts out in the default language.
                  value: titleLocale ? { [titleLocale]: title.trim() } : title.trim(),
                }
              : undefined,
        });
        onSubmit(fullId(id), format);
      }}
      onCancel={onCancel}
    >
      {(id) => {
        const formats = formatsFor(id);
        const format = selected(formats);

        return (
          <>
            {key && (
              <Field>
                <FieldLabel htmlFor={input}>
                  {objectShape(col.schema)?.[key]?.label ?? toLabel(key)}
                </FieldLabel>
                <Input
                  id={input}
                  autoFocus
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </Field>
            )}
            {locales && locales.length > 1 && (
              <Field>
                <FieldLabel>{t(($) => $.i18n.language)}</FieldLabel>
                <OptionSelect
                  aria-label={t(($) => $.i18n.language)}
                  className="w-full"
                  value={entryLocale}
                  options={locales}
                  optionLabel={localeLabel}
                  onChange={setEntryLocale}
                />
              </Field>
            )}
            {format && formats.length > 1 && (
              <Field>
                <FieldLabel>{t(($) => $.newEntryDialog.format)}</FieldLabel>
                <OptionSelect
                  aria-label={t(($) => $.newEntryDialog.format)}
                  className="w-full"
                  value={format}
                  options={formats}
                  optionLabel={(option) => `.${option}`}
                  onChange={setPreferred}
                />
              </Field>
            )}
          </>
        );
      }}
    </PathForm>
  );
}
