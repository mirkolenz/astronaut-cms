/**
 * The forms of a page, such as the fields of an entry. Their values live in a
 * headless editor that shares the page's history, so undo takes back their
 * changes in order with those of the body, and the same on a page without one.
 */
import { useSyncExternalStore } from "react";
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
  mergeRegister,
  type LexicalEditor,
} from "lexical";
import { registerHistory } from "@lexical/history";
import { $dfs } from "@lexical/utils";
import { objectShape } from "@/shared/field-schema";
import {
  asRecord,
  editedText,
  fieldErrors,
  fieldLocale,
  fieldsAlong,
  isInvalid,
  pathLabels,
  propLabels,
} from "@/client/lib/field-values";
import { sameJson } from "@/shared/json";
import { formatPath, propPath, type Diagnostic } from "@/shared/diagnostics";
import {
  baseUpdate,
  canRedo,
  canUndo,
  clearPageHistory,
  forgetEditor,
  historicUpdate,
  pageHistory,
  registerPageHistory,
  subscribeHistory,
} from "@/client/lib/page-history";
import {
  $getComponent,
  $isComponentNode,
  definitionOf,
} from "@/client/editor/nodes/component-nodes";
import { readProps } from "@/client/lib/component-tree";
import { getBodyEditor, select } from "@/client/stores/inspector-store";
import { usePageStore, type Form, type FormValues } from "@/client/stores/page-store";

const valuesState = createState("cms-values", { parse: asRecord });

// Each open form has a headless editor of its own, so dropping its history is dropping the editor's.
const editors = new Map<string, { editor: LexicalEditor; unregister: () => void }>();

const throwError = (error: Error): never => {
  throw error;
};

// Undo and redo go through an editor without content, so the one they restore commits at once.
const history = createEditor({ namespace: "cms-history", onError: throwError });
registerHistory(history, pageHistory, 300);
registerPageHistory(history);

function openEditor(id: string, values: FormValues): void {
  const editor = createEditor({ namespace: "cms-form", onError: throwError });

  // Lexical restores no state whose root is empty.
  editor.update(() => $getRoot().append($createParagraphNode()), {
    discrete: true,
    tag: HISTORIC_TAG,
  });

  const unregister = mergeRegister(
    registerHistory(editor, pageHistory, 300),
    registerPageHistory(editor),
    editor.registerUpdateListener(({ editorState }) => {
      const next = editorState.read(() => $getState($getRoot(), valuesState));
      const form = getForm(id);

      if (form && next !== form.values) patchForm(id, { values: next });
    }),
  );

  baseUpdate(editor, () => $setState($getRoot(), valuesState, values));
  editors.set(id, { editor, unregister });
}

function closeEditor(id: string): void {
  const entry = editors.get(id);

  if (!entry) return;

  entry.unregister();
  forgetEditor(entry.editor);
  editors.delete(id);
  // The next edit of the body still needs a state its step goes back to.
  baseUpdate(history, () => {});
}

/**
 * Opens a form with its values as saved, such as those of an entry once it has
 * been fetched or the defaults of a draft, or loads it anew.
 */
export function openForm(id: string, { values, shape }: Pick<Form, "values" | "shape">): void {
  const current = usePageStore.getState().forms[id];
  // Loaded as they are, the values stay the same object, and so keep their place in the history.
  const same = current !== undefined && sameJson(current.values, values);
  const loaded = same ? current.values : values;

  usePageStore.setState(({ forms }) => ({
    forms: {
      ...forms,
      [id]: { values: loaded, saved: loaded, shape, locale: current?.locale },
    },
  }));

  if (same) return;

  closeEditor(id);
  openEditor(id, loaded);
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
  if (!getForm(id)) return;

  usePageStore.setState(({ forms }) => ({
    forms: Object.fromEntries(Object.entries(forms).filter(([other]) => other !== id)),
  }));
  closeEditor(id);
}

/** Starts the page over, with no forms and no history. */
export function resetForms(): void {
  for (const id of editors.keys()) closeEditor(id);

  clearPageHistory();
  usePageStore.setState({ forms: {}, bodyDirty: false, creating: undefined });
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

  for (const issue of diagnostics) {
    const { path = [], message, schema, body } = issue;
    const [key] = path;
    const field =
      typeof key === "string" && Object.hasOwn(form.shape, key) ? form.shape[key] : undefined;

    if (body || typeof key !== "string" || !field || !Object.is(form.values[key], submitted[key])) {
      remaining.push(issue);

      continue;
    }

    const locale = fieldLocale(fieldsAlong(form.shape, form.values, path) ?? []);
    const place = pathLabels(field, path.slice(1), form.values[key]) ?? [formatPath(path)];

    errors.push({
      key,
      locale,
      // The field words what its own schema refuses.
      message:
        schema && isInvalid(field, form.values[key])
          ? undefined
          : [...place, message].filter(Boolean).join(": "),
    });
  }

  const invalid = invalidProps(remaining);
  // The fields of the form go first, else the props of a component in the body.
  const block = errors.length > 0 ? undefined : invalid[0]?.key;
  const revealing = errors.length > 0 ? id : block;

  patchForm(id, {
    errors,
    locale: errors.find((error) => error.locale)?.locale ?? form.locale,
    refusals: (form.refusals ?? 0) + (revealing ? 1 : 0),
  });

  if (revealing) usePageStore.setState({ revealing });

  if (block) select(block, { reveal: true });

  // The admin words the props it refuses too, in its own language.
  const paths = new Set<string | number | undefined>(invalid.map((prop) => prop.path));
  const others = remaining.filter((issue) => !isSchemaProp(issue) || !paths.has(issue.path?.[0]));

  const worded = new Set(invalid.map((prop) => prop.message));

  return [...others, ...Array.from(worded, (message) => ({ message }))];
}

const isSchemaProp = ({ body, schema }: Diagnostic): boolean => !!body && !!schema;

/** The props in the body that a diagnostic refers to and that are invalid here, in body order. */
function invalidProps(diagnostics: readonly Diagnostic[]) {
  const paths = new Set(diagnostics.filter(isSchemaProp).map(({ path }) => path?.[0]));

  return (
    getBodyEditor()?.read(() =>
      $dfs().flatMap(({ node }) => {
        if (!$isComponentNode(node)) return [];

        const component = $getComponent(node);
        const definition = definitionOf(component);

        if (!definition) return [];

        const props = readProps(component);

        return Object.entries(objectShape(definition.props) ?? {}).flatMap(([key, field]) => {
          const path = propPath(component.name, key);
          const errors = paths.has(path) ? fieldErrors(field, props[key]) : [];

          return errors.map((error) => {
            const label = propLabels(definition.label, key, field, error.path).join(", ");

            return { key: node.getKey(), path, message: `${label}: ${error.message}` };
          });
        });
      }),
    ) ?? []
  );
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

/** Sets a field of a form, as a change to undo, which typing into one text merges into. */
export function setField(id: string, key: string, value: unknown): void {
  const form = getForm(id);

  const entry = editors.get(id);

  if (!form || !entry || usePageStore.getState().creating === id) return;

  const values = { ...form.values, [key]: value };
  const typed = editedText(form.values[key], value);
  const errors = form.errors?.filter(
    (error) => error.key !== key || (error.locale && error.locale !== form.locale),
  );

  patchForm(id, { values, errors });
  historicUpdate(entry.editor, () => $setState($getRoot(), valuesState, values), {
    mergeKey: typed && [id, key, ...typed],
  });
}

/** Undoes the page's latest change, of a form or of the body, which its editor then commits. */
export const undo = (): boolean =>
  !usePageStore.getState().creating && history.dispatchCommand(UNDO_COMMAND, undefined);

export const redo = (): boolean =>
  !usePageStore.getState().creating && history.dispatchCommand(REDO_COMMAND, undefined);

export function useCanUndo(): boolean {
  const steps = useSyncExternalStore(subscribeHistory, canUndo);

  return usePageStore((state) => !state.creating) && steps;
}

export function useCanRedo(): boolean {
  const steps = useSyncExternalStore(subscribeHistory, canRedo);

  return usePageStore((state) => !state.creating) && steps;
}
