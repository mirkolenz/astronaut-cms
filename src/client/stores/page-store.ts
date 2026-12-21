/**
 * What the page that is open holds of unsaved edits. Free of the editor that
 * keeps their history, see `form-store.ts`, since every page asks for them.
 */
import { create } from "zustand";
import type { FieldSchema } from "@/shared/field-schema";

export type FormValues = Record<string, unknown>;

export interface Form {
  values: FormValues;
  /** The values as stored, or those a draft starts from, the form being clean while it has them. */
  saved: FormValues;
  shape: Record<string, FieldSchema>;
  /** What the form is called, as the way back to it from a value it opens. */
  label: string;
  locale?: string;
  /** Why the last save refused a field, by its key, until it is edited, without a message where the field has its own. */
  errors?: { key: string; locale?: string; message?: string }[];
  /** How many saves were refused since the form was last as stored, from which on its fields say what is invalid. */
  refusals?: number;
}

export const NO_STEPS = { undo: false, redo: false };

export const usePageStore = create<{
  forms: Record<string, Form>;
  draftTitle?: {
    collection: string;
    id: string;
    key: string;
    /** A localized title holds the default language alone. */
    value: string | Record<string, string>;
  };
  /** The file collection draft locked until its first save completes. */
  creating?: string;
  /** Whether the page's body, which no form holds, has unsaved edits. */
  bodyDirty: boolean;
  /** Whether images on their way into the body are still to come. */
  isUploading: boolean;
  /** Whether the page's history has a step to undo and to redo. */
  history: { undo: boolean; redo: boolean };
}>()(() => ({ forms: {}, bodyDirty: false, isUploading: false, history: NO_STEPS }));

// An undo back to the stored values gives the very object back, so the form is clean again.
const isDirty = (form: Form | undefined) => form !== undefined && form.values !== form.saved;

export function useFormDirty(id: string): boolean {
  return usePageStore((state) => isDirty(state.forms[id]));
}

/** Takes note of whether the page's body has unsaved edits, which count as the forms' do. */
export function setBodyDirty(dirty: boolean): void {
  if (dirty !== usePageStore.getState().bodyDirty) usePageStore.setState({ bodyDirty: dirty });
}

/** Whether the page has unsaved edits, in a form or in its body, or an image on its way there. */
export function useUnsavedChanges(): boolean {
  return usePageStore(
    (state) => state.bodyDirty || state.isUploading || Object.values(state.forms).some(isDirty),
  );
}
