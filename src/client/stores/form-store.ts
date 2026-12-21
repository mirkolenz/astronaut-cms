/**
 * The forms of a page, such as the fields of an entry. Their values live in a
 * headless editor that shares the page's history, so undo takes back their
 * changes in order with those of the body, and the same on a page without one.
 */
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
  type NodeKey,
} from "lexical";
import { registerHistory, type HistoryStateEntry } from "@lexical/history";
import { $dfs } from "@lexical/utils";
import { isRecord, objectShape } from "@/shared/field-schema";
import {
  asRecord,
  collectionOf,
  editedText,
  fieldLocale,
  fieldsAlong,
  isInvalid,
  stepLabel,
  type ValuePath,
} from "@/client/lib/field-values";
import { sameJson } from "@/shared/json";
import { formatPath, propPath, type Diagnostic } from "@/shared/diagnostics";
import {
  baseUpdate,
  clearPageHistory,
  historicUpdate,
  pageHistory,
  registerPageHistory,
} from "@/client/lib/page-history";
import {
  $getComponent,
  $isComponentNode,
  definitionOf,
} from "@/client/editor/nodes/component-nodes";
import { readProps } from "@/client/lib/component-tree";
import { getBodyEditor, getSelection, select } from "@/client/stores/inspector-store";
import { NO_STEPS, usePageStore, type Form, type FormValues } from "@/client/stores/page-store";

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

/** Takes note of whether the page's history has steps, after an update of an editor sharing it. */
export function syncHistory(): void {
  const undo = pageHistory.undoStack.length > 0;
  const redo = pageHistory.redoStack.length > 0;
  const { history } = usePageStore.getState();

  if (undo !== history.undo || redo !== history.redo)
    usePageStore.setState({ history: { undo, redo } });
}

// Lexical restores no state whose root is empty.
formsEditor.update(() => $getRoot().append($createParagraphNode()), {
  discrete: true,
  tag: HISTORIC_TAG,
});
registerHistory(formsEditor, pageHistory, 300);
registerPageHistory(formsEditor, syncHistory);
formsEditor.registerUpdateListener(({ editorState }) => {
  const values = formsOf(editorState);
  const { forms } = usePageStore.getState();
  // An undo or redo brings the values it restores back to their forms.
  const restored = Object.entries(forms).flatMap(([id, form]) => {
    const next = values[id];

    return next && next !== form.values ? [[id, { ...form, values: next }] as const] : [];
  });

  if (restored.length > 0)
    usePageStore.setState({ forms: { ...forms, ...Object.fromEntries(restored) } });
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

  if (selection && "form" in selection && closes(selection.form)) select(null);
}

/**
 * Opens a form with its values as saved, such as those of an entry once it has
 * been fetched or the defaults of a draft, or loads it anew.
 */
export function openForm(id: string, { values, shape, label }: Omit<Form, "saved">): void {
  const current = usePageStore.getState().forms[id];
  // Loaded as they are, the values stay the same object, and so keep their place in the history.
  const same = current !== undefined && sameJson(current.values, values);
  const loaded = same ? current.values : values;

  usePageStore.setState(({ forms }) => ({
    forms: {
      ...forms,
      [id]: { values: loaded, saved: loaded, shape, label, locale: current?.locale },
    },
  }));

  if (same) return;

  if (current) rebaseHistory(id, loaded);

  setBase(id, loaded);
}

function patchForm(id: string, patch: Partial<Form>): void {
  usePageStore.setState(({ forms }) => {
    const form = forms[id];

    return form ? { forms: { ...forms, [id]: { ...form, ...patch } } } : {};
  });
}

export function setFormLocale(id: string, locale: string): void {
  patchForm(id, { locale });
}

export function closeForm(id: string): void {
  deselect((form) => form === id);

  if (!usePageStore.getState().forms[id]) return;

  usePageStore.setState(({ forms }) => ({ forms: withForm(forms, id, undefined) }));
  rebaseHistory(id, undefined);
  setBase(id, undefined);
}

/** Forgets the history, such as once the changes have been discarded. */
export function clearHistory(): void {
  clearPageHistory();
  usePageStore.setState({ history: NO_STEPS });
}

/** Starts the page over, with no forms and no history. */
export function resetForms(): void {
  deselect(() => true);
  clearHistory();
  usePageStore.setState({ forms: {}, bodyDirty: false, creating: undefined });
  baseUpdate(formsEditor, () => $setState($getRoot(), formsState, {}));
}

/** Takes the values a form was saved with as the ones stored. */
export function markSaved(id: string, values: FormValues): void {
  patchForm(id, { saved: values, errors: undefined, refusals: 0 });
}

/** Shows the findings for unchanged fields, and returns the others for the toast. */
export function showErrors(
  id: string,
  diagnostics: readonly Diagnostic[],
  submitted: FormValues,
): readonly Diagnostic[] {
  const form = getForm(id);

  if (!form) return diagnostics;

  const errors: NonNullable<Form["errors"]> = [];
  const remaining: Diagnostic[] = [];
  let first: { path: ValuePath; locale?: string } | undefined;

  for (const issue of diagnostics) {
    const { path = [], message, schema, body } = issue;
    const [key] = path;

    if (
      body ||
      typeof key !== "string" ||
      !Object.hasOwn(form.shape, key) ||
      !Object.is(form.values[key], submitted[key])
    ) {
      remaining.push(issue);

      continue;
    }

    const steps = fieldsAlong(form.shape, form.values, path) ?? [];
    const locale = fieldLocale(steps);
    const place = steps.length > 0 ? steps.slice(1).map(stepLabel) : [formatPath(path)];

    if (!first || (locale && !first.locale)) {
      const item = steps.findLastIndex(({ parent }) => collectionOf(parent));

      first = { path: path.slice(0, item + 1), locale };
    }

    errors.push({
      key,
      locale,
      message:
        schema && isInvalid(form.shape[key]!, form.values[key])
          ? undefined
          : [...place, message].filter(Boolean).join(": "),
    });
  }

  const block = first ? undefined : invalidBlock(remaining);

  patchForm(id, {
    errors,
    locale: first?.locale ?? form.locale,
    refusals: (form.refusals ?? 0) + (first || block ? 1 : 0),
  });

  if (first?.path.length) select({ form: id }, { field: first.path });
  else if (first) deselect((selected) => selected === id);
  else if (block) select({ block }, { reveal: true });

  return remaining;
}

/** The first currently invalid component that a body diagnostic could refer to. */
function invalidBlock(diagnostics: readonly Diagnostic[]): NodeKey | undefined {
  const paths = new Set(
    diagnostics.filter(({ body, schema }) => body && schema).map(({ path }) => path?.[0]),
  );

  if (paths.size === 0) return undefined;

  return getBodyEditor()?.read(() => {
    for (const { node } of $dfs()) {
      if (!$isComponentNode(node)) continue;

      const component = $getComponent(node);
      const props = readProps(component);
      const hasIssue = Object.entries(objectShape(definitionOf(component)?.props) ?? {}).some(
        ([key, field]) => paths.has(propPath(component.name, key)) && isInvalid(field, props[key]),
      );

      if (hasIssue) return node.getKey();
    }

    return undefined;
  });
}

/** The refused saves of a form, or of the page for the props in its body, as `refusals` of {@link Form}. */
export const useRefusals = (id: string | undefined): number =>
  usePageStore(({ forms }) =>
    (id === undefined ? Object.values(forms) : [forms[id]]).reduce(
      (count, form) => count + (form?.refusals ?? 0),
      0,
    ),
  );

export const getForm = (id: string): Form | undefined => usePageStore.getState().forms[id];

export function useForm(id: string): Form | undefined {
  return usePageStore((state) => state.forms[id]);
}

/** What `select` reads from the forms of the page, which rerenders only once that changes. */
export function useForms<T>(select: (forms: Record<string, Form>) => T): T {
  return usePageStore((state) => select(state.forms));
}

/** Sets a field of a form, as a change to undo, which typing into one text merges into. */
export function setField(id: string, key: string, value: unknown): void {
  const { forms, creating } = usePageStore.getState();
  const form = forms[id];

  if (!form || creating === id) return;

  const values = { ...form.values, [key]: value };
  const typed = editedText(form.values[key], value);
  const errors = form.errors?.filter(
    (error) => error.key !== key || (error.locale && error.locale !== form.locale),
  );

  patchForm(id, { values, errors });
  historicUpdate(
    formsEditor,
    () => $setState($getRoot(), formsState, (forms) => withForm(forms, id, values)),
    { mergeKey: typed && [id, key, ...typed] },
  );
}

/** Undoes the page's latest change, of a form or of the body, which its editor then commits. */
export const undo = (): boolean =>
  !usePageStore.getState().creating && formsEditor.dispatchCommand(UNDO_COMMAND, undefined);

export const redo = (): boolean =>
  !usePageStore.getState().creating && formsEditor.dispatchCommand(REDO_COMMAND, undefined);

export function useCanUndo(): boolean {
  return usePageStore((state) => !state.creating && state.history.undo);
}

export function useCanRedo(): boolean {
  return usePageStore((state) => !state.creating && state.history.redo);
}
