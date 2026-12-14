import { describe, expect, it } from "vitest";
import {
  closeForm,
  getForm,
  openForm,
  redo,
  resetForms,
  setField,
  setFormLocale,
  showErrors,
  undo,
} from "@/client/stores/form-store";

// The editor holding the values commits an undo right after.
const settle = () => new Promise((resolve) => setTimeout(resolve));

const form = (title: string) => ({ values: { title }, shape: {}, label: title });

describe("form history", () => {
  it("undoes typing into one field as one step, back to the stored values", async () => {
    resetForms();
    openForm("posts/a", form("a"));

    const saved = getForm("posts/a")?.values;

    setField("posts/a", "title", "ab");
    setField("posts/a", "title", "abc");
    setField("posts/a", "tags", ["x"]);

    undo();
    await settle();
    expect(getForm("posts/a")?.values).toEqual({ title: "abc" });

    undo();
    await settle();
    expect(getForm("posts/a")?.values).toBe(saved);

    redo();
    await settle();
    expect(getForm("posts/a")?.values).toEqual({ title: "abc" });
  });

  it("passes over the changes of a form loaded anew or closed", async () => {
    resetForms();
    openForm("posts/a", form("a"));
    openForm("posts/b", form("b"));
    setField("posts/a", "title", "a1");
    setField("posts/b", "title", "b1");
    // The edit of a is taken back by loading it anew, and b is closed.
    openForm("posts/a", form("a2"));
    closeForm("posts/b");

    undo();
    await settle();
    expect(getForm("posts/a")?.values).toEqual({ title: "a2" });
    expect(getForm("posts/a")?.values).toBe(getForm("posts/a")?.saved);
  });
});

it("shows a refused save's findings at their fields until each is edited", () => {
  resetForms();
  openForm("posts/a", {
    values: { title: "a" },
    shape: { author: { type: "string" }, items: { type: "string" } },
    label: "a",
  });
  showErrors("posts/a", [
    { path: ["author"], message: "Not found." },
    { path: ["items", 0, "title"], message: "Required." },
    { path: ["Markdown link"], message: "Bad link." },
  ]);
  expect(getForm("posts/a")?.errors).toEqual([
    { key: "author", message: "Not found." },
    { key: "items", message: "items[0].title: Required." },
  ]);

  setField("posts/a", "author", "elena");
  expect(getForm("posts/a")?.errors).toEqual([
    { key: "items", message: "items[0].title: Required." },
  ]);
});

it("selects the first invalid translation and keeps other languages' errors until edited", () => {
  resetForms();
  const shape = { de: { type: "string" }, en: { type: "string" } } as const;

  openForm("a", {
    values: { titles: [{}] },
    shape: {
      shared: { type: "object", shape },
      titles: { type: "array", element: { type: "object", localized: true, shape } },
    },
    label: "a",
  });
  setFormLocale("a", "de");
  expect(getForm("a")?.values).toBe(getForm("a")?.saved);
  showErrors("a", [
    { path: ["shared", "de"], message: "Required" },
    { path: ["titles", 0, "en"], message: "Too short" },
    { path: ["titles", 0, "de"], message: "Required" },
  ]);
  expect(getForm("a")?.locale).toBe("en");
  setField("a", "titles", [{ en: "Title" }]);
  setFormLocale("a", "de");
  expect(getForm("a")?.errors?.map((error) => error.locale)).toEqual([undefined, "de"]);
  expect(getForm("a")?.values).toEqual({ titles: [{ en: "Title" }] });
});
