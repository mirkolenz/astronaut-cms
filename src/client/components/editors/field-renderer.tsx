import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Asterisk,
  Braces,
  ChevronRight,
  File as FileIcon,
  Image as ImageIcon,
  Link as LinkIcon,
  Plus,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { isRecord, isRequired, type FieldSchema } from "@/shared/field-schema";
import { localeLabel } from "@/shared/i18n";
import { useRefusals } from "@/client/stores/form-store";
import { usePageStore, type Form } from "@/client/stores/page-store";
import { mediaRef, type MediaLocation } from "@/shared/media";
import { config } from "@/client/lib/config";
import { arrayMove } from "@/client/lib/arrays";
import {
  asArray,
  asRecord,
  collectionItems,
  collectionOf,
  dateInput,
  emptyValue,
  fieldError,
  fieldLabel,
  fitsType,
  followKeys,
  freeKey,
  fromItems,
  imageValues,
  isBlank,
  isInvalid,
  isUnsettable,
  itemField,
  itemLabel,
  missingFields,
  missingValues,
  newItem,
  newVariant,
  seedValue,
  showsEmpty,
  switchVariant,
  variantLabel,
  type CollectionField,
  type CollectionItem,
  type ItemKey,
  type ValuePath,
} from "@/client/lib/field-values";
import {
  collectionItemActions,
  pasteClipboard,
  pastedItems,
  type ClipboardActions,
} from "@/client/lib/item-actions";
import { collectionKind, collectionLabel, titledId } from "@/client/lib/collections";
import { activeVariant } from "@/shared/field-to-zod";
import { useEntries } from "@/client/queries/use-entries";
import { EntriesError } from "@/client/components/entries-error";
import { MediaPickerDialog } from "@/client/components/media-picker-dialog";
import { SortableList } from "@/client/components/sortable-list";
import { IconButton } from "@/client/components/icon-button";
import { PressedCheck } from "@/client/components/pressed-check";
import { OptionSelect } from "@/client/components/option-select";
import { AssetThumbnail } from "@/client/components/editors/asset-thumbnail";
import {
  ActionItems,
  AddMenu,
  ListControls,
  MissingProps,
  type AddOption,
} from "@/client/components/editors/block-controls";
import { ActionsMenu } from "@/client/components/actions-menu";
import { CollapsibleItem } from "@/client/components/collapsible-item";
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "@/client/components/ui/item";
import { Input } from "@/client/components/ui/input";
import { RichTextEditor } from "@/client/components/editors/rich-text-editor";
import { Textarea } from "@/client/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/client/components/ui/toggle-group";
import { Switch } from "@/client/components/ui/switch";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/client/components/ui/field";
import { Button } from "@/client/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/client/components/ui/combobox";
import { InputGroupAddon, InputGroupButton } from "@/client/components/ui/input-group";

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** The form the values are of, unless they are the props of a component, and the language it shows. */
export const FormContext = createContext<{ form?: string; locale?: string }>({});

/**
 * Where the values shown are in their form, and how an item of a list there
 * opens on a page of its own, where the inspector shows them. Elsewhere,
 * an item unfolds in place.
 */
export const FieldNav = createContext<{ path: ValuePath; open?: (path: ValuePath) => void }>({
  path: [],
});

/** The values inside the one at `step`, as `FieldNav` tells where they are. */
function At({ step, children }: { step: string | number; children: ReactNode }) {
  const nav = use(FieldNav);

  return <FieldNav value={{ ...nav, path: [...nav.path, step] }}>{children}</FieldNav>;
}

/** What every field is shown with: its label, whether it is required, and its description. */
interface ShellProps {
  label?: string;
  /** Announces the label without showing it, for a field its container already names, such as an item of a list. */
  hideLabel?: boolean;
  required?: boolean;
  description?: string;
  /** Clears a field that may do without a value, while it has one. */
  onClear?: () => void;
  clearLabel?: string;
  /** Why the last save refused the value, shown until it is edited. */
  error?: string;
  /** Why the schema refuses the value, asked for once a save was refused. */
  check?: () => string | undefined;
}

// What takes the focus in a field.
const CONTROLS = ":is(input, textarea, button, [contenteditable=true])";

/**
 * Makes a change that adds or removes a control, and focuses the field it adds, so it can be filled in right away.
 * Where it only removes the focused control, the one before it in the same field takes the focus.
 */
function keepFocus(change: () => void): void {
  const controls = (root: ParentNode) => [
    ...root.querySelectorAll<HTMLElement>(`[data-slot=field-content] ${CONTROLS}`),
  ];
  const before = new Set(controls(document));
  const focused = document.activeElement;
  const field = focused?.closest("[data-slot=field-content]");
  const siblings = field ? controls(field) : [];
  const index = siblings.findIndex((control) => control === focused);

  flushSync(change);

  const added = controls(document).filter((control) => !before.has(control));
  // The buttons around a control, such as the handle of an item, are no field of their own.
  const next = added.find((control) => "pageHistory" in control.dataset) ?? added[0];

  if (next || focused?.isConnected) next?.focus();
  else
    (
      siblings.slice(0, index).findLast((control) => control.isConnected) ??
      siblings.find((control) => control.isConnected)
    )?.focus();
}

interface FieldProps<V> extends ShellProps {
  value: V;
  onChange: (value: unknown) => void;
}

interface FieldRendererProps {
  schema: FieldSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  label?: string;
  required?: boolean;
  hideLabel?: boolean;
  /** An item of a list or record, which holds a value in every case. */
  item?: boolean;
  error?: string;
}

export function FieldRenderer({
  schema,
  value,
  onChange,
  label,
  required,
  hideLabel,
  item = false,
  error,
}: FieldRendererProps) {
  // The default shows only while there is no value at all.
  const resolved = value === undefined ? schema.default : value;
  const blank = isBlank(resolved);
  const empty = emptyValue(schema, item);
  // An item is left out of its list only by removing it, so only null clears it.
  const unsettable = item ? schema.nullable === true : isUnsettable(schema);
  const shell: ShellProps = {
    label,
    hideLabel,
    required,
    description: schema.description,
    onClear: unsettable && !blank ? () => onChange(empty) : undefined,
    error,
    check: () => fieldError(schema, value),
  };

  // A control that cannot show that it has no value, such as a switch, asks to set one first.
  if (blank && !showsEmpty(schema)) {
    return <UnsetField {...shell} onSet={() => keepFocus(() => onChange(seedValue(schema)))} />;
  }

  // An emptied input leaves the field as it is without a value.
  const common = {
    ...shell,
    onChange: (next: unknown) => onChange(next === "" ? empty : next),
  };

  // A value of another type, as written by hand, is shown as it is rather than as no value.
  if (!blank && !fitsType(schema, resolved)) {
    return <FallbackField {...common} value={resolved} mismatch />;
  }

  switch (schema.type) {
    case "image":
      return (
        <AssetField
          {...common}
          value={asString(resolved)}
          assetType="image"
          repoOnly={schema.repoOnly}
        />
      );

    case "file":
      return <AssetField {...common} value={asString(resolved)} assetType="file" />;

    case "reference":
      return (
        <ReferenceField {...common} value={asString(resolved)} collection={schema.collection} />
      );

    case "string":
      if (schema.format === "email" || schema.format === "url") {
        return <StringField {...common} value={asString(resolved)} format={schema.format} />;
      }

      if (schema.richText) {
        return (
          <FieldShell {...shell}>
            {/* Apart from the field, whose spacing the open toolbar would add to. */}
            <div>
              <RichTextEditor
                key={schema.richText}
                mode={schema.richText}
                label={label}
                value={asString(resolved)}
                onChange={common.onChange}
              />
            </div>
          </FieldShell>
        );
      }

      return <StringField {...common} value={asString(resolved)} multiline={schema.multiline} />;

    case "number":
      // No number is an empty input, so the default is the hint of one left empty.
      return (
        <NumberField
          {...common}
          value={asNumber(value)}
          placeholder={asNumber(schema.default)}
          integer={schema.integer}
        />
      );

    case "boolean":
      return <BooleanField {...common} value={resolved === true} />;

    case "date":
      return <DateField {...common} value={asString(resolved)} />;

    case "enum":
      // An option may be an empty text, which is chosen as it is.
      // One that may do without a value offers that as an option instead of clearing it.
      return (
        <EnumField
          {...shell}
          onClear={undefined}
          onUnset={unsettable ? () => onChange(empty) : undefined}
          onChange={onChange}
          options={schema.options}
          labels={schema.labels}
          value={resolved}
        />
      );

    case "literal":
      return <LiteralField {...shell} value={schema.value} />;

    case "array":
    case "record":
      return <ListField {...common} schema={schema} value={resolved} />;

    case "tuple":
      return <TupleField {...common} items={schema.items} value={asArray(resolved)} />;

    case "object":
      return schema.localized ? (
        <LocalizedField {...common} shape={schema.shape} value={asRecord(resolved)} />
      ) : (
        <ObjectField {...common} shape={schema.shape} value={asRecord(resolved)} />
      );

    case "union":
      // A plain union has no selector key, so it degrades to the raw editor.
      if (schema.discriminator === undefined) {
        return <FallbackField {...common} value={resolved} />;
      }

      return (
        <UnionField
          {...common}
          schema={schema}
          discriminator={schema.discriminator}
          value={asRecord(resolved)}
        />
      );

    default:
      return <FallbackField {...common} value={resolved} />;
  }
}

/** Whether a save of the form was refused, of any form for the props of a component, so its fields say what is invalid. */
const useRefused = (): boolean => useRefusals(use(FormContext).form) > 0;

/** Opens what holds a value a save refused, once for every refusal. */
function useOpenWhenInvalid(invalid: boolean, open: () => void): void {
  const refusals = useRefusals(use(FormContext).form);
  const onInvalid = useEffectEvent(open);

  useEffect(() => {
    if (invalid) onInvalid();
  }, [invalid, refusals]);
}

/** What a card of fields is called, flagged while required ones in it have no value. */
function CardTitle({ label, missing }: { label: string; missing: readonly string[] }) {
  return (
    <ItemTitle className="w-full">
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <MissingProps labels={missing} />
    </ItemTitle>
  );
}

/** The fields of a group, as a card that opens on demand, or by itself once a save refused one of them. */
function FieldSection({
  group,
  invalid,
  missing,
  children,
}: {
  group: string;
  invalid: boolean;
  missing: readonly string[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);

  useOpenWhenInvalid(invalid, () => setOpen(true));

  return (
    <CollapsibleItem
      size="xs"
      open={open}
      onOpenChange={setOpen}
      label={<CardTitle label={group} missing={missing} />}
    >
      <FieldGroup>{children}</FieldGroup>
    </CollapsibleItem>
  );
}

interface FieldListProps {
  ref?: Ref<HTMLDivElement>;
  shape: Record<string, FieldSchema>;
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  /** Why the last save refused a field, by its key. */
  errors?: Form["errors"];
}

/**
 * The fields of an entry or the props of a component. Once a save refuses
 * them, the focus moves to the first invalid one.
 */
export function FormFields({
  target,
  ...props
}: Omit<FieldListProps, "ref"> & {
  /** The form, or the block of the body by its key, as a refused save names it. */
  target: string;
}) {
  const fields = useRef<HTMLDivElement>(null);
  const revealing = usePageStore((state) => state.revealing === target);

  useEffect(() => {
    if (!revealing) return;

    // The sections and items holding an invalid field may have just opened.
    const frame = requestAnimationFrame(() => {
      fields.current
        ?.querySelectorAll<HTMLElement>(
          `[data-invalid=true] ${CONTROLS}:not(:disabled, [aria-disabled=true])`,
        )
        .values()
        .find((element) => element.checkVisibility({ visibilityProperty: true }))
        ?.focus();
      usePageStore.setState({ revealing: undefined });
    });

    return () => cancelAnimationFrame(frame);
  }, [revealing]);

  return <FieldList ref={fields} {...props} />;
}

/**
 * The fields of an object, those without a `group` first and each group after
 * them as a section that opens on demand. Wide enough, the labels are a column
 * next to the controls.
 */
function FieldList({ ref, shape, values, onChange, errors }: FieldListProps) {
  const refused = useRefused();
  const groups = Map.groupBy(Object.entries(shape), ([, field]) => field.group ?? "");
  const byKey = errors && Map.groupBy(errors, (error) => error.key);
  const render = ([key, field]: [string, FieldSchema]) => (
    <At key={key} step={key}>
      <FieldRenderer
        schema={field}
        value={values[key]}
        onChange={(value) => onChange(key, value)}
        label={fieldLabel(key, field)}
        required={isRequired(field)}
        error={
          byKey
            ?.get(key)
            ?.flatMap(({ message }) => message || [])
            .join(" ") || undefined
        }
      />
    </At>
  );

  return (
    <FieldGroup ref={ref}>
      {groups.get("")?.map(render)}
      {[...groups].flatMap(([group, fields]) =>
        group
          ? [
              <FieldSection
                key={group}
                group={group}
                invalid={fields.some(
                  ([key, field]) => byKey?.has(key) || (refused && isInvalid(field, values[key])),
                )}
                missing={missingFields(Object.fromEntries(fields), (key) => isBlank(values[key]))}
              >
                {fields.map(render)}
              </FieldSection>,
            ]
          : [],
      )}
    </FieldGroup>
  );
}

/**
 * The props of a field's control: the id its label names it by, what is wrong with its value, and the marker
 * that binds it to the page's history, so undo there undoes the page rather than the text.
 */
interface ControlProps {
  id: string;
  "aria-label"?: string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
  "data-page-history": true;
}

/**
 * A field's label, control and description. Given as a function, the control
 * gets its props from the field, else the field is a set of controls its legend names.
 */
function FieldShell({
  label,
  hideLabel,
  required,
  hint,
  description,
  onClear,
  clearLabel,
  error: refusal,
  check,
  children,
}: ShellProps & {
  /** What kind of value the field takes, where its input does not show it. */
  hint?: { icon: LucideIcon; text: string };
  children: ReactNode | ((control: ControlProps) => ReactNode);
}) {
  const { t } = useTranslation();
  const id = useId();
  const single = typeof children === "function";
  const refused = useRefused();
  const error = refusal ?? (refused ? check?.() : undefined);
  const invalid = error ? true : undefined;
  const errorId = error && `${id}-error`;
  const content = (
    <FieldContent className="min-w-0 gap-1.5" data-invalid={invalid}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          {single
            ? children({
                id,
                "aria-label": hideLabel ? label : undefined,
                "aria-invalid": invalid,
                "aria-describedby": errorId,
                "data-page-history": true,
              })
            : children}
        </div>
        {onClear && (
          <IconButton
            label={
              clearLabel ??
              (label ? t(($) => $.editors.clearNamed, { label }) : t(($) => $.editors.clear))
            }
            className="mt-1.5"
            onClick={() => keepFocus(onClear)}
          >
            <X />
          </IconButton>
        )}
      </div>
      {description && <FieldDescription>{description}</FieldDescription>}
      {error && <FieldError id={errorId}>{error}</FieldError>}
    </FieldContent>
  );

  // Unlabelled, the field is one its container already names, such as an item of a list.
  if (!label || hideLabel) return content;

  const caption = (
    <>
      <span>
        {label}
        {/* A word joiner, so the marker never wraps onto a line of its own. */}
        {required && (
          <span className="text-destructive">
            {"\u2060"}
            <Asterisk className="ml-0.5 inline size-3 align-text-top" />
            <span className="sr-only">{t(($) => $.editors.required)}</span>
          </span>
        )}
      </span>
      {hint && (
        <span className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground">
          <hint.icon className="size-3" />
          {hint.text}
        </span>
      )}
    </>
  );

  if (!single) {
    return (
      <FieldSet className="min-w-0" data-invalid={invalid} aria-describedby={errorId}>
        <FieldLegend variant="label" className="flex flex-wrap items-center gap-2">
          {caption}
        </FieldLegend>
        {content}
      </FieldSet>
    );
  }

  return (
    <Field orientation="responsive" data-invalid={invalid}>
      <FieldLabel
        htmlFor={id}
        className="flex-wrap @md/field-group:min-h-9 @md/field-group:max-w-36"
      >
        {caption}
      </FieldLabel>
      {content}
    </Field>
  );
}

function StringField({
  value,
  onChange,
  format,
  multiline = false,
  ...shell
}: FieldProps<string> & { format?: "email" | "url"; multiline?: boolean }) {
  // A text written with line breaks keeps them in a textarea, which stays one while it is edited.
  const [wrapped, setWrapped] = useState(multiline);

  if (!wrapped && value.includes("\n")) setWrapped(true);

  return (
    <FieldShell {...shell}>
      {(control) =>
        wrapped ? (
          <Textarea
            {...control}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            rows={4}
          />
        ) : (
          <Input
            {...control}
            type={format ?? "text"}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        )
      }
    </FieldShell>
  );
}

function NumberField({
  value,
  onChange,
  integer,
  placeholder,
  ...shell
}: FieldProps<number | undefined> & { integer?: boolean; placeholder?: number }) {
  return (
    <FieldShell {...shell}>
      {(control) => (
        <Input
          {...control}
          type="number"
          value={value ?? ""}
          placeholder={placeholder?.toString()}
          onChange={({ target }) =>
            // Left to the validator to refuse a fraction where an integer is wanted.
            onChange(Number.isNaN(target.valueAsNumber) ? "" : target.valueAsNumber)
          }
          step={integer ? 1 : "any"}
        />
      )}
    </FieldShell>
  );
}

function BooleanField({ value, onChange, ...shell }: FieldProps<boolean>) {
  return (
    <FieldShell {...shell}>
      {(control) => (
        <div className="flex min-h-9 items-center">
          {/* A native button is what the label beside it names and toggles. */}
          <Switch
            {...control}
            nativeButton
            render={<button />}
            checked={value}
            onCheckedChange={(checked) => onChange(checked)}
          />
        </div>
      )}
    </FieldShell>
  );
}

/**
 * A date, or a date and time. An empty one takes a date alone, as content usually
 * has. A timestamp is edited in the zone it is written in and keeps its seconds
 * and offset, so only what is edited changes.
 */
function DateField({ value, onChange, ...shell }: FieldProps<string>) {
  const input = dateInput(value);

  return (
    <FieldShell {...shell}>
      {(control) => (
        <Input
          {...control}
          type={input.type}
          value={input.value}
          onChange={(e) => onChange(input.read(e.target.value))}
        />
      )}
    </FieldShell>
  );
}

/** A value fixed by the schema, shown but never edited. */
function LiteralField({ value, ...shell }: ShellProps & { value: unknown }) {
  return (
    <FieldShell {...shell}>
      {(control) => <Input {...control} readOnly value={String(value)} className="font-mono" />}
    </FieldShell>
  );
}

// The option of a select that leaves a field without a value.
const UNSET = -1;

function EnumField({
  options,
  labels,
  value,
  onChange,
  onUnset,
  ...shell
}: FieldProps<unknown> & {
  options: (string | number | boolean | null)[];
  labels?: Record<string, string>;
  /** Leaves the field without a value, offered as an option where it may do without one. */
  onUnset?: () => void;
}) {
  const { t } = useTranslation();
  // By index, since an option may be null, which a select takes as no value.
  const selected = options.findIndex((option) => Object.is(option, value));

  return (
    <FieldShell {...shell}>
      {(control) => (
        <OptionSelect
          {...control}
          className="w-full"
          placeholder={t(($) => $.editors.choose)}
          value={selected < 0 ? (onUnset ? UNSET : null) : selected}
          options={[...(onUnset ? [UNSET] : []), ...options.keys()]}
          optionLabel={(index) =>
            index === UNSET
              ? t(($) => $.editors.unset)
              : (labels?.[String(options[index])] ?? String(options[index]))
          }
          onChange={(index) => (index === UNSET ? onUnset?.() : onChange(options[index]))}
        />
      )}
    </FieldShell>
  );
}

function AssetField({
  value,
  onChange,
  assetType,
  repoOnly,
  ...shell
}: FieldProps<string> & { assetType: "image" | "file"; repoOnly?: boolean }) {
  const { t } = useTranslation();
  const kind = assetType === "image" ? t(($) => $.editors.image) : t(($) => $.editors.file);
  const [showPicker, setShowPicker] = useState(false);

  const handleSelect = (location: MediaLocation) => {
    // Root-absolute ("/src/assets/x.png"), or the object store's public URL.
    // Either resolves at render time, so it never needs to be a relative one.
    onChange(mediaRef(location, config.media));
    setShowPicker(false);
  };

  return (
    <FieldShell
      {...shell}
      hint={{ icon: assetType === "image" ? ImageIcon : FileIcon, text: kind }}
    >
      {(control) => (
        <>
          <div className="flex gap-2">
            <Input
              {...control}
              type="text"
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder={kind}
              className="flex-1"
            />
            <Button
              type="button"
              variant="outline"
              aria-label={
                shell.label ? t(($) => $.editors.browseNamed, { label: shell.label }) : undefined
              }
              onClick={() => setShowPicker(true)}
            >
              {t(($) => $.editors.browse)}
            </Button>
          </div>
          {assetType === "image" && (
            <AssetThumbnail
              src={value || undefined}
              className="size-24 rounded-2xl border border-border"
            />
          )}
          <MediaPickerDialog
            open={showPicker}
            kind={assetType === "image" ? "image" : undefined}
            repoOnly={repoOnly}
            onSelect={handleSelect}
            onCancel={() => setShowPicker(false)}
          />
        </>
      )}
    </FieldShell>
  );
}

type ReferenceProps = FieldProps<string> & { collection: string };

/** An entry of a collection, typed in for a source collection, whose ids only the site's parser knows. */
function ReferenceField(props: ReferenceProps) {
  return collectionKind(props.collection) === "source" ? (
    <TypedReferenceField {...props} />
  ) : (
    <PickedReferenceField {...props} />
  );
}

/** Picks an entry of a collection, searched by typing its id, and emptied like any other input. */
function PickedReferenceField({ value, onChange, collection, ...shell }: ReferenceProps) {
  const { t } = useTranslation();
  // The titles take reading the entries, so they wait for the list to be opened.
  const [opened, setOpened] = useState(false);
  const { data: entries, isLoading, error, refetch } = useEntries(collection, opened);
  const titles = useMemo(() => new Map(entries?.map(({ id, title }) => [id, title])), [entries]);
  const ids = useMemo(() => [...titles.keys()], [titles]);
  const label = (id: string) => titledId(id, titles.get(id));
  const name = collectionLabel(collection);
  const select = t(($) => $.editors.selectFrom, { collection: name });

  const failure = error && <EntriesError error={error} onRetry={() => void refetch()} />;

  if (failure && !entries) return <FieldShell {...shell}>{failure}</FieldShell>;

  return (
    <FieldShell {...shell} hint={{ icon: LinkIcon, text: name }}>
      {(control) => (
        <>
          {failure}
          <Combobox
            items={ids}
            itemToStringLabel={label}
            value={value || null}
            onValueChange={(id) => onChange(id ?? "")}
            onOpenChange={(open) => open && setOpened(true)}
          >
            <ComboboxInput {...control} placeholder={select} showTrigger={false}>
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" aria-label={select} render={<ComboboxTrigger />} />
              </InputGroupAddon>
            </ComboboxInput>
            <ComboboxContent>
              <ComboboxEmpty>
                {isLoading ? t(($) => $.editors.loading) : t(($) => $.editors.nothingFound)}
              </ComboboxEmpty>
              <ComboboxList>
                {(id: string) => (
                  <ComboboxItem key={id} value={id}>
                    <span className="truncate">{label(id)}</span>
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        </>
      )}
    </FieldShell>
  );
}

/** An entry of a source collection, typed in by its id. */
function TypedReferenceField({ value, onChange, collection, ...shell }: ReferenceProps) {
  return (
    <FieldShell {...shell} hint={{ icon: LinkIcon, text: collectionLabel(collection) }}>
      {(control) => <Input {...control} value={value} onChange={(e) => onChange(e.target.value)} />}
    </FieldShell>
  );
}

// A tuple is a fixed-length, heterogeneous list: each position has its own
// schema, so there is no add/remove, only per-slot editing.
function TupleField({
  items,
  value,
  onChange,
  ...shell
}: FieldProps<unknown[]> & { items: FieldSchema[] }) {
  const updateItem = (index: number, newValue: unknown) => {
    // Only a missing position is seeded, an explicit null stays.
    onChange(
      items.map((item, i) =>
        i === index ? newValue : value[i] === undefined ? newItem(item) : value[i],
      ),
    );
  };

  return (
    <FieldShell {...shell}>
      <div className="space-y-4 rounded-2xl border border-border p-4">
        {items.map((item, i) => (
          <At key={i} step={i}>
            <FieldRenderer
              schema={item}
              value={value[i]}
              onChange={(v) => updateItem(i, v)}
              label={`${i + 1}`}
              item
            />
          </At>
        ))}
      </div>
    </FieldShell>
  );
}

/** Keys that follow the items of a list through any change, so their local state stays with them. */
function useItemKeys(items: readonly unknown[]): string[] {
  const [state, setState] = useState<{ items?: readonly unknown[]; keys: readonly ItemKey[] }>({
    keys: [],
  });
  const keys = state.items === items ? state.keys : followKeys(state.keys, items);

  if (state.items !== items) setState({ items, keys });

  return keys.map(({ key }) => key);
}

const NO_ITEMS: readonly unknown[] = [];

/** The items of a list that are open, with those added since it was first shown opening by themselves. */
function useOpenItems(keys: readonly string[]) {
  const [state, setState] = useState(() => ({
    known: new Set(keys),
    open: new Set<string>(),
  }));
  const added = keys.filter((key) => !state.known.has(key));

  if (added.length > 0) {
    setState({ known: state.known.union(new Set(added)), open: state.open.union(new Set(added)) });
  }

  const toggle = (key: string, open: boolean) =>
    setState((current) => {
      const next = new Set(current.open);

      if (open) next.add(key);
      else next.delete(key);

      return { ...current, open: next };
    });

  return { isOpen: (key: string) => state.open.has(key), toggle };
}

// The kinds of items a list takes: the variants of a union, as a structured component takes its children.
function addOptions(item: FieldSchema): AddOption[] {
  return item.type === "union" && item.discriminator
    ? item.variants.map((_, index) => ({ key: String(index), label: variantLabel(item, index) }))
    : [{ key: "", label: item.label }];
}

/**
 * A list or record, sorted by dragging. A structured item opens on a page of
 * its own where `FieldNav` can, else it is a card that unfolds into its
 * fields, opening by itself once added or refused by a save. A single value is
 * edited in its row.
 */
function ListField({
  schema,
  value,
  onChange,
  ...shell
}: FieldProps<unknown> & { schema: CollectionField }) {
  const { path, open } = use(FieldNav);
  const item = itemField(schema);
  const isList = schema.type === "array";
  const structured = collectionOf(schema) !== undefined;
  const items = collectionItems(schema, value);
  const listKeys = useItemKeys(Array.isArray(value) ? value : NO_ITEMS);
  const keyOf = ([key]: CollectionItem) =>
    typeof key === "number" ? (listKeys[key] ?? String(key)) : key;
  const { isOpen, toggle } = useOpenItems(items.map(keyOf));
  // What an async paste adds to, as the value it was started with may be edited meanwhile.
  const latest = useRef(value);

  useLayoutEffect(() => {
    latest.current = value;
  });

  const set = (next: readonly CollectionItem[]) => onChange(fromItems(schema, next));
  const append = (make: (current: readonly CollectionItem[]) => CollectionItem[] | undefined) => {
    const current = collectionItems(schema, latest.current);
    const [first, ...rest] = make(current) ?? [];

    if (!first) return;

    // A new structured item opens right away, the first of them, so it can be filled in.
    keepFocus(() => {
      set([...current, first, ...rest]);

      if (structured) open?.([...path, first[0]]);
    });
  };
  // Only structured items are copied as JSON, so only they are pasted.
  const paste = () =>
    void pasteClipboard((text) => append((current) => pastedItems(schema, current, text)));

  return (
    <FieldShell {...shell}>
      <div className="space-y-2">
        <SortableList
          items={items}
          getKey={keyOf}
          label={(entry) => itemLabel(schema, entry)}
          onMove={(from, to) => set(arrayMove(items, from, to))}
          className="space-y-2"
        >
          {(entry, index, handle) => {
            const onItemChange = (next: unknown) => set(items.with(index, [entry[0], next]));
            const actions = collectionItemActions(schema, items, index, set);

            if (structured && open) {
              return (
                <ItemLink
                  schema={schema}
                  entry={entry}
                  handle={handle}
                  actions={actions}
                  onOpen={() => open([...path, entry[0]])}
                />
              );
            }

            return structured ? (
              <ItemCard
                schema={schema}
                entry={entry}
                handle={handle}
                open={isOpen(keyOf(entry))}
                onOpenChange={(open) => toggle(keyOf(entry), open)}
                onChange={onItemChange}
                actions={actions}
              />
            ) : (
              <ItemRow
                schema={schema}
                entry={entry}
                handle={handle}
                onChange={onItemChange}
                onRemove={() => keepFocus(() => set(items.toSpliced(index, 1)))}
              />
            );
          }}
        </SortableList>
        <ListControls onPaste={structured ? paste : undefined}>
          {isList ? (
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
    </FieldShell>
  );
}

interface ItemProps {
  schema: CollectionField;
  entry: CollectionItem;
  handle: ReactNode;
}

/** A single value of a list or record, such as a tag, edited in its row. */
function ItemRow({
  schema,
  entry,
  handle,
  onChange,
  onRemove,
}: ItemProps & { onChange: (value: unknown) => void; onRemove: () => void }) {
  const { t } = useTranslation();
  const [key, value] = entry;
  const label = itemLabel(schema, entry);

  return (
    <div className="flex items-center gap-2">
      {handle}
      {typeof key === "string" && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{key}</span>
      )}
      <div className="min-w-0 flex-1">
        <FieldRenderer
          schema={itemField(schema)}
          value={value}
          onChange={onChange}
          label={label}
          hideLabel
          item
        />
      </div>
      <IconButton label={t(($) => $.editors.removeNamed, { label })} onClick={onRemove}>
        <Trash2 />
      </IconButton>
    </div>
  );
}

/** What can be done to an item, behind a menu named after it. */
function ItemMenu({ label, actions }: { label: string; actions: ClipboardActions }) {
  const { t } = useTranslation();

  return (
    <ActionsMenu variant="ghost" size="icon-xs" label={t(($) => $.editors.actionsNamed, { label })}>
      <ActionItems actions={actions} />
    </ActionsMenu>
  );
}

/** A structured item of a list or record, named by its summary and first image, that opens on a page of its own. */
function ItemLink({
  schema,
  entry,
  handle,
  actions,
  onOpen,
}: ItemProps & { actions: ClipboardActions; onOpen: () => void }) {
  const item = itemField(schema);
  const [, value] = entry;
  const label = itemLabel(schema, entry);
  const [image] = imageValues(item, value);
  const invalid = useRefused() && isInvalid(item, value);

  return (
    <Item
      variant="outline"
      size="xs"
      data-invalid={invalid || undefined}
      className="hover:bg-muted data-invalid:border-destructive"
    >
      {handle}
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        {image && (
          <ItemMedia>
            <AssetThumbnail src={image} className="size-8 rounded-md" />
          </ItemMedia>
        )}
        <ItemContent className="min-w-0">
          <CardTitle label={label} missing={missingValues(item, value)} />
        </ItemContent>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
      <ItemActions>
        <ItemMenu label={label} actions={actions} />
      </ItemActions>
    </Item>
  );
}

/** A structured item of a list or record, named by its summary and first image, that unfolds into its fields. */
function ItemCard({
  schema,
  entry,
  handle,
  open,
  onOpenChange,
  onChange,
  actions,
}: ItemProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: unknown) => void;
  actions: ClipboardActions;
}) {
  const item = itemField(schema);
  const [, value] = entry;
  const label = itemLabel(schema, entry);
  const [image] = imageValues(item, value);
  const refused = useRefused();

  useOpenWhenInvalid(refused && isInvalid(item, value), () => onOpenChange(true));

  return (
    <CollapsibleItem
      size="xs"
      open={open}
      onOpenChange={onOpenChange}
      handle={handle}
      icon={image && <AssetThumbnail src={image} className="size-8 rounded-md" />}
      label={<CardTitle label={label} missing={missingValues(item, value)} />}
      actions={<ItemMenu label={label} actions={actions} />}
    >
      <FieldRenderer schema={item} value={value} onChange={onChange} label={label} hideLabel item />
    </CollapsibleItem>
  );
}

function ObjectField({
  shape,
  value,
  onChange,
  ...shell
}: FieldProps<Record<string, unknown>> & { shape: Record<string, FieldSchema> }) {
  const fields = (
    <FieldList
      shape={shape}
      values={value}
      onChange={(key, v) => onChange({ ...value, [key]: v })}
    />
  );

  return (
    <FieldShell {...shell}>
      {/* Unlabelled, the object is an item its container already frames. */}
      {shell.label && !shell.hideLabel ? (
        <div className="rounded-2xl border border-border p-4">{fields}</div>
      ) : (
        fields
      )}
    </FieldShell>
  );
}

export function FieldLanguages({
  locales,
  active,
  onChange,
  errors,
}: {
  locales: string[];
  active: string;
  onChange: (locale: string) => void;
  errors?: Form["errors"];
}) {
  const { t } = useTranslation();

  return (
    <ToggleGroup
      variant="outline"
      size="sm"
      spacing={0}
      aria-label={t(($) => $.i18n.language)}
      value={[active]}
      onValueChange={([locale]) => locale && onChange(locale)}
    >
      {locales.map((locale) => (
        <ToggleGroupItem
          key={locale}
          value={locale}
          aria-invalid={errors?.some((error) => error.locale === locale)}
          className="aria-invalid:text-destructive"
        >
          <PressedCheck />
          {localeLabel(locale)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function referenceText(value: unknown): string {
  if (Array.isArray(value) || isRecord(value)) {
    return Object.values(value).map(referenceText).filter(Boolean).join("\n\n");
  }

  return typeof value === "number" || typeof value === "boolean" ? String(value) : asString(value);
}

function LocalizedField({
  shape,
  value,
  onChange,
  ...shell
}: FieldProps<Record<string, unknown>> & { shape: Record<string, FieldSchema> }) {
  const { t } = useTranslation();
  const { locale } = use(FormContext);
  const locales = Object.keys(shape);
  const source = config.contentI18n?.defaultLocale ?? locales[0] ?? "";
  const [local, setLocal] = useState(source);
  const active = locale ?? local;
  const field = shape[active];
  const original = value[source];

  return (
    <FieldShell
      {...shell}
      onClear={active === source ? shell.onClear : undefined}
      clearLabel={t(($) => $.editors.clearTranslations)}
    >
      <div className="space-y-2">
        {!locale && <FieldLanguages locales={locales} active={active} onChange={setLocal} />}
        {active !== source && !isBlank(original) && (
          <div className="flex items-start gap-2">
            <details className="min-w-0 flex-1 text-sm text-muted-foreground">
              <summary className="cursor-pointer">{localeLabel(source)}</summary>
              <p lang={source} className="whitespace-pre-wrap">
                {referenceText(original)}
              </p>
            </details>
            {isBlank(value[active]) && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => onChange({ ...value, [active]: structuredClone(original) })}
              >
                {t(($) => $.i18n.copyFrom, { language: localeLabel(source) })}
              </Button>
            )}
          </div>
        )}
        {field && (
          <At key={active} step={active}>
            <FieldRenderer
              label={shell.label}
              hideLabel
              schema={field}
              value={value[active]}
              onChange={(v) => onChange({ ...value, [active]: v })}
              required={isRequired(field)}
            />
          </At>
        )}
      </div>
    </FieldShell>
  );
}

/** Adds an item to a record under a key the editor types, a free one if it is taken. */
function NewKeyInput({ onAdd }: { onAdd: (key: string) => void }) {
  const { t } = useTranslation();
  const [key, setKey] = useState("");

  const add = () => {
    if (!key.trim()) return;

    onAdd(key.trim());
    setKey("");
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        type="text"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;

          e.preventDefault();
          add();
        }}
        placeholder={t(($) => $.editors.newKey)}
        aria-label={t(($) => $.editors.newKey)}
        className="h-8 max-w-48"
      />
      <Button type="button" variant="outline" size="sm" onClick={add}>
        <Plus />
        {t(($) => $.editors.add)}
      </Button>
    </div>
  );
}

function UnionField({
  schema,
  discriminator,
  value,
  onChange,
  ...shell
}: FieldProps<Record<string, unknown>> & {
  schema: Extract<FieldSchema, { type: "union" }>;
  discriminator: string;
}) {
  const { t } = useTranslation();
  const { variants } = schema;

  const selectedVariant = activeVariant(schema, value);
  const selectedIndex = selectedVariant ? variants.indexOf(selectedVariant) : -1;
  // The selector above already sets the discriminator.
  const shape = Object.fromEntries(
    Object.entries(selectedVariant?.type === "object" ? selectedVariant.shape : {}).filter(
      ([key]) => key !== discriminator,
    ),
  );

  return (
    <FieldShell {...shell}>
      <OptionSelect
        aria-label={t(($) => $.editors.variant)}
        className="w-full"
        placeholder={t(($) => $.editors.choose)}
        value={selectedIndex < 0 ? null : selectedIndex}
        options={[...variants.keys()]}
        optionLabel={(index) => variantLabel(schema, index)}
        onChange={(index) => onChange(switchVariant(schema, value, index))}
      />
      {Object.keys(shape).length > 0 && (
        <div className="rounded-2xl border border-border p-4">
          <FieldList
            shape={shape}
            values={value}
            onChange={(key, v) => onChange({ ...value, [key]: v })}
          />
        </div>
      )}
    </FieldShell>
  );
}

/** A field that may do without a value and has none, until one is set. */
function UnsetField({ onSet, ...shell }: ShellProps & { onSet: () => void }) {
  const { t } = useTranslation();

  return (
    <FieldShell {...shell}>
      <div>
        <Button type="button" variant="outline" size="xs" onClick={onSet}>
          {t(($) => $.editors.setValue)}
        </Button>
      </div>
    </FieldShell>
  );
}

const toJson = (value: unknown): string => (isBlank(value) ? "" : JSON.stringify(value, null, 2));

function parseJson(text: string): { value: unknown } | undefined {
  if (!text.trim()) return { value: "" };

  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** Any value as JSON, written only while it is valid. A `mismatch` is one of a type the field does not take. */
function FallbackField({
  value,
  onChange,
  mismatch = false,
  ...shell
}: FieldProps<unknown> & { mismatch?: boolean }) {
  const { t } = useTranslation();
  const json = useMemo(() => toJson(value), [value]);
  // What is typed, until the value changes elsewhere, such as by an undo.
  const [draft, setDraft] = useState<{ text: string; json: string; invalid: boolean }>();
  const current = draft?.json === json ? draft : undefined;
  const text = current?.text ?? json;
  const invalidJson = current?.invalid ?? false;
  const error = invalidJson
    ? t(($) => $.editors.invalidJson)
    : mismatch
      ? t(($) => $.editors.wrongType)
      : shell.error;

  return (
    <FieldShell {...shell} hint={{ icon: Braces, text: t(($) => $.editors.raw) }} error={error}>
      {(control) => (
        <Textarea
          {...control}
          // Undo takes back the text typed while it is no JSON, which the page has none of.
          data-page-history={invalidJson ? undefined : true}
          value={text}
          onChange={(e) => {
            const parsed = parseJson(e.target.value);

            setDraft({
              text: e.target.value,
              json: parsed ? toJson(parsed.value) : json,
              invalid: !parsed,
            });

            if (parsed) onChange(parsed.value);
          }}
          rows={3}
          className="font-mono"
        />
      )}
    </FieldShell>
  );
}
