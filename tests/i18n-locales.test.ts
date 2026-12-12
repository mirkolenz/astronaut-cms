import { describe, expect, it } from "vitest";
import en from "@/client/i18n/locales/en";
import de from "@/client/i18n/locales/de";

interface Messages {
  readonly [key: string]: string | Messages;
}

/** Every message by its dotted key. */
const flatten = (messages: Messages, prefix = ""): Map<string, string> =>
  new Map(
    Object.entries(messages).flatMap(([key, value]) =>
      typeof value === "string" ? [[prefix + key, value]] : [...flatten(value, `${prefix}${key}.`)],
    ),
  );

const placeholders = (message: string): string[] =>
  [...message.matchAll(/\{\{(\w+)\}\}/g)].map(([, name]) => name ?? "").toSorted();

describe("admin translations", () => {
  const english = flatten(en);
  const german = flatten(de);

  it("translate every message with the same placeholders", () => {
    expect([...german.keys()].toSorted()).toEqual([...english.keys()].toSorted());

    for (const [key, message] of english) {
      expect(placeholders(german.get(key) ?? ""), key).toEqual(placeholders(message));
    }
  });

  it("quote in German style", () => {
    for (const [key, message] of german) expect(message, key).not.toContain('"');
  });
});
