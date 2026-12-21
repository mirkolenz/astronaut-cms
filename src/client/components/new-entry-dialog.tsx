import { useId, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { join } from "pathe";
import { components } from "virtual:astronaut-cms/user-config";
import { usePathRefusal } from "@/client/hooks/use-path-refusal";
import { collectionLabel } from "@/client/lib/collections";
import config from "@/client/lib/config";
import { localeLabel } from "@/shared/i18n";
import { entryFormats, type EntryFormat } from "@/shared/types";
import { FormDialog } from "@/client/components/form-dialog";
import { OptionSelect } from "@/client/components/option-select";
import { PathForm } from "@/client/components/path-dialog";
import { Field, FieldLabel } from "@/client/components/ui/field";

interface NewEntryDialogProps {
  open: boolean;
  collection: string;
  /** Ids already in the collection, which a new entry may not take. */
  existingIds: readonly string[];
  /** Folder the entry is created in, below any locale; the typed id is appended to it. */
  basePath?: string;
  /** Content languages, when the collection is localized. */
  locales?: string[];
  /** Language preselected in that case, i.e. the one being browsed. */
  locale?: string | null;
  onSubmit: (id: string, format: EntryFormat) => void;
  onCancel: () => void;
}

export function NewEntryDialog({ open, ...props }: NewEntryDialogProps) {
  return (
    <FormDialog open={open} onCancel={props.onCancel}>
      <NewEntryForm {...props} />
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
}: Omit<NewEntryDialogProps, "open">) {
  const { t } = useTranslation();
  const refusal = usePathRefusal();
  const taken = new Set(existingIds);
  const col = config.collections[collection]!;
  const nested = col.loaderType === "glob";
  const [entryLocale, setEntryLocale] = useState(locale ?? "");
  const [preferred, setPreferred] = useState<EntryFormat | undefined>(
    Object.keys(components).length ? "mdx" : undefined,
  );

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
      confirmLabel={t(($) => $.common.create)}
      validate={(id) =>
        refusal.id(id, { nested, slugged: nested }, (value) => taken.has(fullId(value))) ??
        (formatsFor(id).length ? null : t(($) => $.newEntryDialog.noFormat))
      }
      onSubmit={(id) => {
        const format = selected(formatsFor(id));

        if (format) onSubmit(fullId(id), format);
      }}
      onCancel={onCancel}
    >
      {(id) => {
        const formats = formatsFor(id);
        const format = selected(formats);

        return (
          <>
            <SelectField
              label={t(($) => $.i18n.language)}
              value={entryLocale}
              options={locales ?? []}
              optionLabel={localeLabel}
              onChange={setEntryLocale}
            />
            {format && (
              <SelectField
                label={t(($) => $.newEntryDialog.format)}
                value={format}
                options={formats}
                optionLabel={(f) => `.${f}`}
                onChange={setPreferred}
              />
            )}
          </>
        );
      }}
    </PathForm>
  );
}

/** A labeled choice among `options`, shown only when there is more than one. */
function SelectField<T extends string>({
  label,
  value,
  options,
  optionLabel,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  optionLabel: (option: T) => ReactNode;
  onChange: (value: T) => void;
}) {
  const id = useId();

  if (options.length < 2) return null;

  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <OptionSelect
        id={id}
        className="w-full"
        value={value}
        options={options}
        optionLabel={optionLabel}
        onChange={onChange}
      />
    </Field>
  );
}
