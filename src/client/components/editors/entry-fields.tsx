import { memo, useMemo } from "react";
import { config } from "@/client/lib/config";
import { hasLocalizedFields } from "@/client/lib/field-values";
import { setField, setFormLocale, useForm } from "@/client/stores/form-store";
import {
  FieldLanguages,
  FormContext,
  FormFields,
} from "@/client/components/editors/field-renderer";

/** The fields of a form on the page, such as those of an entry. */
export const EntryFields = memo(function EntryFields({ form: id }: { form: string }) {
  const form = useForm(id);
  const { contentI18n } = config;
  const locale = form?.locale ?? contentI18n?.defaultLocale;
  const context = useMemo(() => ({ form: id, locale }), [id, locale]);

  return (
    form && (
      <FormContext value={context}>
        {locale && contentI18n && Object.values(form.shape).some(hasLocalizedFields) && (
          <FieldLanguages
            locales={contentI18n.locales}
            active={locale}
            onChange={(next) => setFormLocale(id, next)}
            errors={form.errors}
          />
        )}
        {Object.keys(form.shape).length > 0 && (
          <FormFields
            target={id}
            shape={form.shape}
            values={form.values}
            onChange={(key, value) => setField(id, key, value)}
            errors={form.errors?.filter((error) => !error.locale || error.locale === locale)}
          />
        )}
      </FormContext>
    )
  );
});
