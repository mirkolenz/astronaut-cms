/**
 * The values of a form that open in the inspector: a list or record of
 * structured items to reorder and add to, and each of its items to edit on its
 * own. It works the same for the fields of an entry and the props of a
 * component, with breadcrumbs leading back to the fields.
 */
import { memo, use, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { FieldSchema } from "@/shared/field-schema";
import type { ButtonCrumb } from "@/client/components/button-breadcrumbs";
import config from "@/client/lib/config";
import { arrayMove } from "@/client/lib/arrays";
import {
  movesWithin,
  pasteClipboard,
  pastedItems,
  withClipboard,
  writeClipboard,
  type ItemActions,
} from "@/client/lib/item-actions";
import {
  collectionItems,
  collectionMissing,
  collectionOf,
  collectionSummary,
  contentKeys,
  fieldLabel,
  fieldLocale,
  fieldsAlong,
  freeKey,
  fromItems,
  hasLocalizedFields,
  itemField,
  itemLabel,
  missingValues,
  newItem,
  newVariant,
  setAt,
  stepLabel,
  valueSummary,
  variantLabel,
  type CollectionItem,
  type FieldStep,
  type ValuePath,
} from "@/client/lib/field-values";
import { select, useFormField } from "@/client/stores/inspector-store";
import { setField, setFormLocale, useForm, useForms } from "@/client/stores/form-store";
import type { Form } from "@/client/stores/page-store";
import {
  FieldLanguages,
  FieldList,
  FieldNavContext,
  FieldRenderer,
  keepFocus,
  NewKeyInput,
} from "@/client/components/editors/field-renderer";
import {
  AddMenu,
  EmptyHint,
  InspectorSection,
  InspectorView,
  ItemButton,
  ListControls,
  type AddOption,
} from "@/client/components/editors/block-controls";
import { SortableList } from "@/client/components/sortable-list";

interface FormProps {
  shape: Record<string, FieldSchema>;
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
}

// How the values of a form on the page open in the inspector.
const openField = (id: string, field: ValuePath) =>
  select(field.length > 0 ? { form: id } : null, { field });

const useFormNav = (id: string, selected: ValuePath, locale = config.contentI18n?.defaultLocale) =>
  useMemo(
    () => ({ form: id, selected, locale, open: (field: ValuePath) => openField(id, field) }),
    [id, selected, locale],
  );

const CONTROL =
  ":is(input, textarea, button, [contenteditable=true]):not(:disabled, [aria-disabled=true])";

function findInvalid(root: ParentNode | null): HTMLElement | undefined {
  return root
    ?.querySelectorAll<HTMLElement>(`[data-invalid=true] ${CONTROL}`)
    .values()
    .find((element) => element.checkVisibility({ visibilityProperty: true }));
}

/** The fields of a form on the page, such as those of an entry. */
export const EntryFields = memo(function EntryFields({ form: id }: { form: string }) {
  const form = useForm(id);
  const nav = useFormNav(id, useFormField(id), form?.locale);
  const refusals = form?.errors?.length ? form.refusals : undefined;
  const fields = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!refusals) return;

    // The form's section or inspector may have just opened.
    const frame = requestAnimationFrame(() => {
      const inspector = document.querySelector(`[data-inspector-form="${CSS.escape(id)}"]`);

      (findInvalid(inspector) ?? findInvalid(fields.current))?.focus();
    });

    return () => cancelAnimationFrame(frame);
  }, [id, refusals]);

  return (
    form && (
      <FieldNavContext value={nav}>
        {nav.locale && config.contentI18n && Object.values(form.shape).some(hasLocalizedFields) && (
          <FieldLanguages
            locales={config.contentI18n.locales}
            active={nav.locale}
            onChange={(locale) => {
              const steps = fieldsAlong(form.shape, form.values, nav.selected);

              if (steps && fieldLocale(steps)) select(null);

              setFormLocale(id, locale);
            }}
            errors={form.errors}
          />
        )}
        {Object.keys(form.shape).length > 0 && (
          <FieldList
            ref={fields}
            shape={form.shape}
            values={form.values}
            onChange={(key, value) => setField(id, key, value)}
            errors={form.errors?.filter((error) => !error.locale || error.locale === nav.locale)}
          />
        )}
      </FieldNavContext>
    )
  );
});

// The fields of a form that open in the inspector, lists or records of structured items.
const formCollections = ({ shape }: Form) =>
  Object.entries(shape).flatMap(([key, field]) => {
    const collection = collectionOf(field);

    return collection ? [{ key, collection }] : [];
  });

/** Whether a form on the page has fields that open in the inspector, which changes with its schema only. */
export const useHasFormOutline = (): boolean =>
  useForms((forms) =>
    Object.values(forms).some(({ shape }) =>
      Object.values(shape).some((field) => collectionOf(field)),
    ),
  );

/** The fields of the forms on the page that open in the inspector, while nothing is selected. */
export function FormOutline() {
  const forms = useForms((forms) => forms);

  return Object.entries(forms).map(([id, form]) => {
    const collections = formCollections(form);

    return (
      collections.length > 0 && (
        <InspectorSection key={id} title={form.label}>
          <ul className="space-y-1.5">
            {collections.map(({ key, collection }) => {
              const items = collectionItems(collection, form.values[key]);

              return (
                <li key={key}>
                  <ItemButton
                    label={fieldLabel(key, collection)}
                    summary={collectionSummary(collection, items)}
                    count={items.length}
                    missing={collectionMissing(collection, items)}
                    onOpen={() => openField(id, [key])}
                  />
                </li>
              );
            })}
          </ul>
        </InspectorSection>
      )
    );
  });
}

/** A value of a form on the page that its fields have opened. */
export function FormInspector({ form: id, field }: { form: string; field: ValuePath }) {
  const form = useForm(id);
  const nav = useFormNav(id, field, form?.locale);

  return (
    form && (
      <FieldNavContext value={nav}>
        <FieldInspector
          crumbs={[]}
          label={form.label}
          shape={form.shape}
          values={form.values}
          onChange={(key, value) => setField(id, key, value)}
        />
      </FieldNavContext>
    )
  );
}

// What the inspector opens: a collection, or one of its items.
const opens = (step: FieldStep) => collectionOf(step.field) || collectionOf(step.parent);

// The kinds of items a list takes: the variants of a union, as a structured component takes its children.
function addOptions(item: FieldSchema): AddOption[] {
  return item.type === "union" && item.discriminator
    ? item.variants.map((_, index) => ({ key: String(index), label: variantLabel(item, index) }))
    : [{ key: "", label: item.label }];
}

/** How the item at `path` moves and goes among the items of its collection, the value `list`. */
function itemActions(
  step: FieldStep,
  list: unknown,
  path: ValuePath,
  setAtPath: (path: ValuePath, value: unknown) => void,
  open: (path: ValuePath) => void,
): ItemActions | undefined {
  const collection = collectionOf(step.parent);

  if (!collection) return undefined;

  const listPath = path.slice(0, -1);
  const items = collectionItems(collection, list);
  const index = items.findIndex(([key]) => key === step.key);
  const isList = collection.type === "array";
  const set = (next: readonly CollectionItem[]) => setAtPath(listPath, fromItems(collection, next));

  return withClipboard(
    {
      move: movesWithin(items.length, index, (to) => {
        set(arrayMove(items, index, to));
        open([...listPath, isList ? to : step.key]);
      }),
      duplicate: () => {
        const key = isList ? index + 1 : freeKey(items, String(step.key));

        set(items.toSpliced(index + 1, 0, [key, structuredClone(step.value)]));
      },
      remove: () => {
        set(items.toSpliced(index, 1));
        open(listPath);
      },
    },
    () => writeClipboard(JSON.stringify(isList ? step.value : { [step.key]: step.value }, null, 2)),
  );
}

/**
 * The value of a form its fields have opened. `label` names the fields, the
 * way back to them, after the `crumbs` that lead to the form itself.
 */
export function FieldInspector({
  crumbs,
  label,
  shape,
  values,
  onChange,
}: FormProps & { crumbs: readonly ButtonCrumb[]; label: string }) {
  const { t } = useTranslation();
  const { selected: path, open } = use(FieldNavContext);
  const steps = fieldsAlong(shape, values, path);
  const step = steps?.at(-1);
  const gone = !step;
  // What an async paste reads, as the values it was started with may be edited meanwhile.
  const latest = useRef(values);

  useLayoutEffect(() => {
    latest.current = values;
  });

  // The value is gone, such as with the changes discarded.
  useEffect(() => {
    if (gone) open([]);
  }, [gone, open]);

  if (!steps || !step) return null;

  const setAtPath = (target: ValuePath, value: unknown) => {
    const [key, ...rest] = target;

    if (typeof key === "string") onChange(key, setAt(latest.current[key], rest, value));
  };
  const back = [
    ...crumbs,
    { label, onSelect: () => open([]) },
    ...steps
      .slice(0, -1)
      .flatMap((ancestor, index) =>
        opens(ancestor)
          ? [{ label: stepLabel(ancestor), onSelect: () => open(path.slice(0, index + 1)) }]
          : [],
      ),
  ];
  const actions = itemActions(step, steps.at(-2)?.value, path, setAtPath, open);
  const collection = collectionOf(step.field);
  // Fields keeping state of their own start over with another value.
  const key = JSON.stringify(path);

  if (!collection) {
    return (
      <InspectorView key={key} crumbs={back} title={stepLabel(step)} actions={actions}>
        <FieldRenderer
          schema={step.field}
          value={step.value}
          onChange={(value) => setAtPath(path, value)}
          path={path}
          label={stepLabel(step)}
          hideLabel
          item
        />
      </InspectorView>
    );
  }

  const item = itemField(collection);
  const items = collectionItems(collection, step.value);
  const keys = contentKeys(items.map(([, value]) => value));
  const set = (next: readonly CollectionItem[]) => setAtPath(path, fromItems(collection, next));
  // New items open right away, the first of them, so it can be filled in.
  const append = (make: (items: readonly CollectionItem[]) => CollectionItem[] | undefined) => {
    const current = collectionItems(
      collection,
      fieldsAlong(shape, latest.current, path)?.at(-1)?.value,
    );
    const added = make(current);
    const [first] = added ?? [];

    if (!added || !first) return;

    keepFocus(() => {
      set([...current, ...added]);
      open([...path, first[0]]);
    });
  };
  const paste = async () => {
    const text = await pasteClipboard((clipboard) => clipboard);

    if (text) append((current) => pastedItems(collection, current, text));
  };

  return (
    <InspectorView
      key={key}
      crumbs={back}
      title={stepLabel(step)}
      description={collection.description}
      actions={actions}
    >
      <div className="space-y-2">
        <SortableList
          items={items}
          getKey={([itemKey]) =>
            typeof itemKey === "number" ? (keys[itemKey] ?? String(itemKey)) : itemKey
          }
          label={(entry) => itemLabel(collection, entry)}
          onMove={(from, to) => set(arrayMove(items, from, to))}
          className="space-y-1.5"
        >
          {([itemKey, value], _, handle) => (
            <div className="flex items-center gap-1">
              {handle}
              <ItemButton
                label={itemLabel(collection, [itemKey, value])}
                summary={typeof itemKey === "string" ? valueSummary(item, value) : undefined}
                missing={missingValues(item, value)}
                onOpen={() => open([...path, itemKey])}
              />
            </div>
          )}
        </SortableList>
        {items.length === 0 && <EmptyHint>{t(($) => $.editors.noItems)}</EmptyHint>}
        <ListControls onPaste={() => void paste()}>
          {collection.type === "array" ? (
            <AddMenu
              options={addOptions(item)}
              onAdd={(option) =>
                append((current) => [
                  [
                    current.length,
                    item.type === "union" ? newVariant(item, Number(option)) : newItem(item),
                  ],
                ])
              }
            />
          ) : (
            <NewKeyInput
              onAdd={(name) => append((current) => [[freeKey(current, name), newItem(item)]])}
            />
          )}
        </ListControls>
      </div>
    </InspectorView>
  );
}
