/**
 * The forms of a page, such as the fields of an entry. Their values live in a
 * headless editor that shares the page's history, so undo takes back their
 * changes in order with those of the body, and the same on a page without one.
 */
import { create } from "zustand";
import {
  $createParagraphNode,
  $getRoot,
  $getState,
  $setState,
  HISTORIC_TAG,
  REDO_COMMAND,
  UNDO_COMMAND,
  createEditor,
  createState,
  type EditorState,
} from "lexical";
import { registerHistory, type HistoryStateEntry } from "@lexical/history";
import { isRecord, type FieldSchema } from "@/shared/field-schema";
import {
  asRecord,
  collectionOf,
  editedText,
  fieldLocale,
  fieldsAlong,
} from "@/client/lib/field-values";
import { sameJson } from "@/shared/json";
import { formatDiagnostic, type Diagnostic } from "@/shared/diagnostics";
import {
  baseUpdate,
  clearPageHistory,
  hasStep,
  historicUpdate,
  pageHistory,
  registerSkipUnchanged,
} from "@/client/lib/page-history";
import { getSelection, isBlockSelection, select } from "@/client/stores/inspector-store";

export type FormValues = Record<string, unknown>;

export interface Form {
  values: FormValues;
  /** The values as stored, or those a draft starts from, the form being clean while it has them. */
  saved: FormValues;
  shape: Record<string, FieldSchema>;
  /** What the form is called, as the way back to it from a value it opens. */
  label: string;
  locale?: string;
  /** Why the last save refused a field, by its key, until the field is edited or saved. */
  errors?: { key: string; locale?: string; message: string }[];
}

const NO_STEPS = { undo: false, redo: false };

const useFormStore = create<{
  forms: Record<string, Form>;
  /** Whether the page's body, which no form holds, has unsaved edits. */
  bodyDirty: boolean;
  /** Whether the page's history has a step to undo and to redo. */
  history: { undo: boolean; redo: boolean };
}>()(() => ({ forms: {}, bodyDirty: false, history: NO_STEPS }));

const formsState = createState("cms-forms", {
  parse: (value): Record<string, FormValues> =>
    isRecord(value)
      ? Object.fromEntries(Object.entries(value).map(([id, values]) => [id, asRecord(values)]))
      : {},
});

// Headless, it holds the values of the page's forms for as long as the admin runs.
const formsEditor = createEditor({
  namespace: "cms-forms",
  onError: (error) => {
    throw error;
  },
});

let depths = { undo: 0, redo: 0 };

/** Takes note of whether the page's history has steps, after an update of an editor sharing it. */
export function syncHistory(): void {
  const { undoStack, redoStack } = pageHistory;

  if (undoStack.length === depths.undo && redoStack.length === depths.redo) return;

  depths = { undo: undoStack.length, redo: redoStack.length };
  useFormStore.setState({ history: { undo: hasStep(undoStack), redo: hasStep(redoStack) } });
}

// Lexical restores no state whose root is empty.
formsEditor.update(() => $getRoot().append($createParagraphNode()), {
  discrete: true,
  tag: HISTORIC_TAG,
});
registerHistory(formsEditor, pageHistory, 300);
registerSkipUnchanged(formsEditor);
formsEditor.registerUpdateListener(({ editorState }) => {
  const values = editorState.read(() => $getState($getRoot(), formsState));
  const { forms } = useFormStore.getState();
  // An undo or redo brings the values it restores back to their forms.
  const restored = Object.entries(forms).flatMap(([id, form]) => {
    const next = values[id];

    return next && next !== form.values ? [[id, { ...form, values: next }] as const] : [];
  });

  if (restored.length > 0)
    useFormStore.setState({ forms: { ...forms, ...Object.fromEntries(restored) } });

  syncHistory();
});

type AllForms = Record<string, FormValues>;

const omit = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([other]) => other !== key));

// Every form, with one set, or left out once it closes.
const withForm = <T>(
  forms: Record<string, T>,
  id: string,
  form: T | undefined,
): Record<string, T> => (form === undefined ? omit(forms, id) : { ...forms, [id]: form });

const formsOf = (state: EditorState): AllForms =>
  state.read(() => $getState($getRoot(), formsState));

// Sets a form's values, or leaves them out, as where its history starts.
const setBase = (id: string, values: FormValues | undefined) =>
  baseUpdate(formsEditor, () =>
    $setState($getRoot(), formsState, (forms) => withForm(forms, id, values)),
  );

/**
 * Sets a form's values, or leaves them out, in every state the history
 * restores, so undo passes over the form's earlier changes, as for a form
 * loaded anew or closed.
 */
function rebaseHistory(id: string, values: FormValues | undefined): void {
  const rebased = (entry: HistoryStateEntry): HistoryStateEntry => {
    if (entry.editor !== formsEditor) return entry;

    const before = formsOf(entry.editorState);

    // Most states never held the form, or hold these very values, and stay as they are.
    if (before[id] === values) return entry;

    const forms = withForm(before, id, values);

    // Parsed anew, the state still holds the very values of the other forms, which their dirtiness compares.
    return {
      ...entry,
      editorState: formsEditor.parseEditorState(entry.editorState.toJSON(), () =>
        $setState($getRoot(), formsState, forms),
      ),
    };
  };

  for (const stack of [pageHistory.undoStack, pageHistory.redoStack]) {
    stack.splice(0, stack.length, ...stack.map(rebased));
  }

  if (pageHistory.current) pageHistory.current = rebased(pageHistory.current);
}

// The inspector closes with the forms it shows a value of.
function deselect(closes: (form: string) => boolean): void {
  const selection = getSelection();

  if (selection && !isBlockSelection(selection) && closes(selection.form)) select(null);
}

/**
 * Opens a form with its values as saved, such as those of an entry once it has
 * been fetched or the defaults of a draft, or loads it anew.
 */
export function openForm(id: string, { values, shape, label }: Omit<Form, "saved">): void {
  const current = useFormStore.getState().forms[id];
  // Loaded as they are, the values stay the same object, and so keep their place in the history.
  const same = current !== undefined && sameJson(current.values, values);
  const loaded = same ? current.values : values;

  useFormStore.setState(({ forms }) => ({
    forms: {
      ...forms,
      [id]: { values: loaded, saved: loaded, shape, label, locale: current?.locale },
    },
  }));

  if (same) return;

  if (current) rebaseHistory(id, loaded);

  setBase(id, loaded);
}

export function setFormLocale(id: string, locale: string): void {
  const form = getForm(id);

  if (!form) return;

  useFormStore.setState(({ forms }) => ({ forms: { ...forms, [id]: { ...form, locale } } }));
}

export function closeForm(id: string): void {
  deselect((form) => form === id);

  if (!useFormStore.getState().forms[id]) return;

  useFormStore.setState(({ forms }) => ({ forms: withForm(forms, id, undefined) }));
  rebaseHistory(id, undefined);
  setBase(id, undefined);
}

/** Forgets the history, such as once the changes have been discarded. */
export function clearHistory(): void {
  clearPageHistory();
  depths = { undo: 0, redo: 0 };
  useFormStore.setState({ history: NO_STEPS });
}

/** Starts the page over, with no forms and no history. */
export function resetForms(): void {
  deselect(() => true);
  clearHistory();
  useFormStore.setState({ forms: {}, bodyDirty: false });
  baseUpdate(formsEditor, () => $setState($getRoot(), formsState, {}));
}

/** Takes the values a form was saved with as the ones stored. */
export function markSaved(id: string, values: FormValues): void {
  useFormStore.setState(({ forms }) => {
    const form = forms[id];

    return form ? { forms: { ...forms, [id]: { ...form, saved: values, errors: undefined } } } : {};
  });
}

/** Shows the findings of a refused save at the fields of a form they are about. */
export function showErrors(id: string, diagnostics: readonly Diagnostic[]): void {
  const form = getForm(id);

  if (!form) return;

  const errors: NonNullable<Form["errors"]> = [];
  let first: string | undefined;

  for (const diagnostic of diagnostics) {
    const { path = [], message } = diagnostic;
    const [key] = path;

    if (typeof key !== "string" || !Object.hasOwn(form.shape, key)) continue;

    const steps = fieldsAlong(form.shape, form.values, path) ?? [];
    const locale = fieldLocale(steps);

    if (locale && !first) {
      first = locale;
      const item = steps.findLastIndex(({ parent }) => collectionOf(parent));

      if (item >= 0) select({ form: id }, { field: path.slice(0, item + 1) });
      else deselect((selected) => selected === id);
    }

    errors.push({
      key,
      locale,
      message: path.length === 1 ? message : formatDiagnostic(diagnostic),
    });
  }

  useFormStore.setState(({ forms }) => ({
    forms: { ...forms, [id]: { ...form, errors, locale: first ?? form.locale } },
  }));
}

export const getForm = (id: string): Form | undefined => useFormStore.getState().forms[id];

export function useForm(id: string): Form | undefined {
  return useFormStore((state) => state.forms[id]);
}

/** What `select` reads from the forms of the page, which rerenders only once that changes. */
export function useForms<T>(select: (forms: Record<string, Form>) => T): T {
  return useFormStore((state) => select(state.forms));
}

// An undo back to the stored values gives the very object back, so the form is clean again.
const isDirty = (form: Form | undefined) => form !== undefined && form.values !== form.saved;

export function useFormDirty(id: string): boolean {
  return useFormStore((state) => isDirty(state.forms[id]));
}

/** Takes note of whether the page's body has unsaved edits, which count as the forms' do. */
export function setBodyDirty(dirty: boolean): void {
  useFormStore.setState({ bodyDirty: dirty });
}

/** Whether the page has unsaved edits, in a form or in its body. */
export function useUnsavedChanges(): boolean {
  return useFormStore((state) => state.bodyDirty || Object.values(state.forms).some(isDirty));
}

/** Sets a field of a form, as a change to undo, which typing into one text merges into. */
export function setField(id: string, key: string, value: unknown): void {
  const form = useFormStore.getState().forms[id];

  if (!form) return;

  const values = { ...form.values, [key]: value };
  const typed = editedText(form.values[key], value);
  const errors = form.errors?.filter(
    (error) => error.key !== key || (error.locale && error.locale !== form.locale),
  );

  useFormStore.setState(({ forms }) => ({
    forms: { ...forms, [id]: { ...form, values, errors } },
  }));
  historicUpdate(
    formsEditor,
    () => $setState($getRoot(), formsState, (forms) => withForm(forms, id, values)),
    typed && [id, key, ...typed].join("/"),
  );
}

/** Undoes the page's latest change, of a form or of the body, which its editor then commits. */
export const undo = (): boolean => formsEditor.dispatchCommand(UNDO_COMMAND, undefined);

export const redo = (): boolean => formsEditor.dispatchCommand(REDO_COMMAND, undefined);

export function useCanUndo(): boolean {
  return useFormStore((state) => state.history.undo);
}

export function useCanRedo(): boolean {
  return useFormStore((state) => state.history.redo);
}
