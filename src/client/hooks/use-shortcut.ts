import { useEffect, useEffectEvent } from "react";

/** A key combination as `Shortcut` shows it, where "mod" is Cmd or Ctrl. */
type ShortcutKeys = readonly string[];

type KeyEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

const isLatinLetter = (key: string) => key.length === 1 && key >= "a" && key <= "z";

/**
 * Whether the event presses exactly the keys, the last being the key and the
 * others modifiers. A letter is the one the layout types, or on a layout
 * without Latin letters, such as Cyrillic, the one at its place on a US keyboard.
 */
export function matchesShortcut(event: KeyEvent, keys: ShortcutKeys): boolean {
  const key = keys.at(-1)?.toLowerCase() ?? "";
  const typed = event.key.toLowerCase();
  const modifiers = {
    mod: event.metaKey || event.ctrlKey,
    Shift: event.shiftKey,
    Alt: event.altKey,
  };

  return (
    (typed === key ||
      (isLatinLetter(key) && !isLatinLetter(typed) && event.code === `Key${key.toUpperCase()}`)) &&
    Object.entries(modifiers).every(([name, pressed]) => keys.includes(name) === pressed)
  );
}

// A disabled button that keeps the focus prevents every key, though it handles none.
const isHandled = ({ defaultPrevented, target }: KeyboardEvent) =>
  defaultPrevented && !(target instanceof Element && target.matches("button[aria-disabled=true]"));

/**
 * Runs `handler` instead of the browser's default on the keys anywhere on the
 * page, unless something handled them already or `enabled` says otherwise.
 */
export function useShortcut(
  keys: ShortcutKeys,
  handler: () => void,
  enabled: boolean | ((event: KeyboardEvent) => boolean) = true,
): void {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      isHandled(event) ||
      !matchesShortcut(event, keys) ||
      !(typeof enabled === "function" ? enabled(event) : enabled)
    ) {
      return;
    }

    event.preventDefault();
    handler();
  });

  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);

    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
