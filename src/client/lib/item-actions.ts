/** What can be done to an item of a list, or to a block of the body, and how it goes over the clipboard. */
import i18n from "i18next";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { uniqueName } from "@/shared/paths";
import { arrayMove } from "@/client/lib/arrays";
import {
  asRecord,
  freeKey,
  itemField,
  type CollectionField,
  type CollectionItem,
} from "@/client/lib/field-values";
import { toastError } from "@/client/components/toast";

const OFFSETS = [-1, 1] as const;

/** One place up, or down. */
export type Offset = (typeof OFFSETS)[number];

/** Moving something one place up, or down, where there is something to move past. */
export type Moves = Partial<Record<Offset, () => void>>;

/** What can be done to an item besides moving it. */
export interface ClipboardActions {
  duplicate: () => void;
  copy: () => void;
  cut: () => void;
  remove: () => void;
}

export interface ItemActions extends ClipboardActions {
  move: Moves;
}

/** The moves that `can` be made, each made by `move`. */
export const movesOf = (can: (offset: Offset) => boolean, move: (offset: Offset) => void): Moves =>
  Object.fromEntries(OFFSETS.filter(can).map((offset) => [offset, () => move(offset)]));

/** Completes how something moves and goes with copying it, and cutting it once it is copied. */
export const withClipboard = <T extends Omit<ClipboardActions, "copy" | "cut">>(
  actions: T,
  copy: () => Promise<boolean>,
): T & Pick<ClipboardActions, "copy" | "cut"> => ({
  ...actions,
  copy: () => void copy(),
  cut: () => void copy().then((copied) => copied && actions.remove()),
});

/**
 * What can be done to the item at `index` of a list or record, which `set`
 * writes back. `follow` learns where a moved item went, or that it is gone.
 */
export function collectionItemActions(
  collection: CollectionField,
  items: readonly CollectionItem[],
  index: number,
  set: (items: readonly CollectionItem[]) => void,
  follow?: (key: CollectionItem[0] | undefined) => void,
): ItemActions {
  const [key, value] = items[index] ?? [index, undefined];
  const isList = collection.type === "array";

  return withClipboard(
    {
      move: movesOf(
        (offset) => items[index + offset] !== undefined,
        (offset) => {
          set(arrayMove(items, index, index + offset));
          follow?.(isList ? index + offset : key);
        },
      ),
      duplicate: () =>
        set(
          items.toSpliced(index + 1, 0, [
            isList ? index + 1 : freeKey(items, String(key)),
            structuredClone(value),
          ]),
        ),
      remove: () => {
        set(items.toSpliced(index, 1));
        follow?.(undefined);
      },
    },
    () => writeClipboard(JSON.stringify(isList ? value : { [key]: value }, null, 2)),
  );
}

/** Tells the user that the browser may deny access to the clipboard. */
export const toastDenied = (): void => toastError(i18n.t(($) => $.editors.clipboardDenied));

/** Pastes the clipboard's text by `paste`, which an empty clipboard leaves out. */
export async function pasteClipboard<T>(paste: (text: string) => T): Promise<T | undefined> {
  let text: string;

  try {
    text = await navigator.clipboard.readText();
  } catch {
    toastDenied();

    return undefined;
  }

  return text.trim() ? paste(text) : undefined;
}

/** Writes text to the clipboard, and tells whether it did. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);

    return true;
  } catch {
    toastDenied();

    return false;
  }
}

/** The items pasted into a collection, as the JSON of one item or of several, which must all fit it. */
export function pastedItems(
  collection: CollectionField,
  items: readonly CollectionItem[],
  text: string,
): CollectionItem[] | undefined {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    toastError(i18n.t(($) => $.editors.pasteInvalid));

    return undefined;
  }

  const item = fieldSchemaToZod(itemField(collection));
  const fits = (candidate: unknown) => item.safeParse(candidate).success;
  const pasted: CollectionItem[] = [];

  if (collection.type === "array") {
    const entries = fits(value) || !Array.isArray(value) ? [value] : value;

    for (const entry of entries) pasted.push([items.length + pasted.length, entry]);
  } else {
    const taken = new Set(items.map(([key]) => key));

    for (const [name, entry] of Object.entries(asRecord(value))) {
      const key = uniqueName(name, (candidate) => taken.has(candidate));

      taken.add(key);
      pasted.push([key, entry]);
    }
  }

  if (pasted.length === 0 || !pasted.every(([, entry]) => fits(entry))) {
    toastError(i18n.t(($) => $.editors.pasteUnfit));

    return undefined;
  }

  return pasted;
}
