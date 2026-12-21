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
  locale?: string;
  /** Why the last save refused a field, by its key, until it is edited, without a message where the field has its own. */
  errors?: { key: string; locale?: string; message?: string }[];
  /** How many saves were refused since the form was last as stored, from which on its fields say what is invalid. */
  refusals?: number;
}

export const usePageStore = create<{
  forms: Record<string, Form>;
  /** The file collection draft locked until its first save completes. */
  creating?: string;
  /** Whether the page's body, which no form holds, has unsaved edits. */
  bodyDirty: boolean;
  /** Whether images on their way into the body are still to come. */
  isUploading: boolean;
  /** The form, or the block of the body by its key, whose first invalid field a refused save focuses. */
  revealing?: string;
}>()(() => ({ forms: {}, bodyDirty: false, isUploading: false }));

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
