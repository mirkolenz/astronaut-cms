import { expect, it } from "vitest";
import { matchesShortcut } from "@/client/hooks/use-shortcut";

const press = (key: string, code: string) => ({
  key,
  code,
  metaKey: true,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
});

it("matches a letter by the layout, or by its place where the layout has no Latin letters", () => {
  expect(matchesShortcut(press("s", "KeyS"), ["mod", "S"])).toBe(true);
  // Cyrillic, where the key of S types "ы".
  expect(matchesShortcut(press("ы", "KeyS"), ["mod", "S"])).toBe(true);
  // AZERTY, where the key at the place of Z types "w".
  expect(matchesShortcut(press("w", "KeyZ"), ["mod", "Z"])).toBe(false);
});
