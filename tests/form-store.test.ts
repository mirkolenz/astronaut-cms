import i18n from "i18next";
import { describe, expect, it } from "vitest";
import en from "@/client/i18n/locales/en";
import { fieldError } from "@/client/lib/field-values";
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
import { getSelection, registerBodyEditor } from "@/client/stores/inspector-store";
import { usePageStore } from "@/client/stores/page-store";
import { openEditor } from "@tests/fixtures/editor";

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

  it("keeps slash-containing field names distinct from nested paths", async () => {
    resetForms();
    openForm("posts/a", { ...form("a"), values: { "a/b": "one", a: { b: "two" } } });
    setField("posts/a", "a/b", "first");
    setField("posts/a", "a", { b: "second" });
    undo();
    await settle();

    expect(getForm("posts/a")?.values).toEqual({ "a/b": "first", a: { b: "two" } });
  });

  it("locks a draft and shared history during creation, then permits edits again", async () => {
    resetForms();
    openForm("draft", form("a"));
    setField("draft", "title", "b");
    usePageStore.setState({ creating: "draft" });

    setField("draft", "title", "c");
    undo();
    await settle();
    expect(getForm("draft")?.values.title).toBe("b");

    usePageStore.setState({ creating: undefined });
    undo();
    await settle();
    expect(getForm("draft")?.values.title).toBe("a");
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
  const issues = [
    { path: ["author"], message: "Not found." },
    { path: ["items", 0, "title"], message: "Required." },
    { path: ["Markdown link"], message: "Bad link." },
  ];
  showErrors("posts/a", issues, getForm("posts/a")!.values);
  expect(getForm("posts/a")?.errors).toEqual([
    { key: "author", message: "Not found." },
    { key: "items", message: "items[0].title: Required." },
  ]);

  setField("posts/a", "author", "elena");
  expect(getForm("posts/a")?.errors).toEqual([
    { key: "items", message: "items[0].title: Required." },
  ]);
});

it("leaves what breaks the schema to the fields, which word it themselves", async () => {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });

  const shape = {
    title: { type: "string" },
    links: {
      type: "array",
      element: { type: "object", shape: { name: { type: "string", maxLength: 3 } } },
    },
  } as const;
  const links = [{ name: "long" }];

  expect(fieldError(shape.title, undefined)).toBe("This field is required.");
  expect(fieldError(shape.links, links)).toBe("long: Name: Too long, the maximum length is 3.");
  expect(fieldError({ type: "object", shape }, { links })).toBeUndefined();

  resetForms();
  openForm("a", { values: { links }, shape, label: "a" });
  showErrors(
    "a",
    [
      { path: ["title"], message: "Invalid input", schema: true },
      { path: ["links", 0, "name"], message: "Taken." },
    ],
    { links },
  );
  expect(getForm("a")?.errors).toEqual([
    { key: "title", message: undefined },
    { key: "links", message: "long: Name: Taken." },
  ]);
});

it("reveals invalid props in a schema-less entry and keeps details in the toast", () => {
  resetForms();

  const unregister = registerBodyEditor(openEditor('<Figure src="/a.png" />').editor);
  const required = { message: "Required.", schema: true, body: true } as const;

  openForm("a", { values: {}, shape: {}, label: "a" });
  const issues = [{ ...required, path: ['<Figure> prop "alt"'] }];

  expect(showErrors("a", issues, {})).toEqual(issues);
  expect(getSelection()).toEqual({ block: expect.any(String) });
  expect(getForm("a")?.refusals).toBe(1);
  unregister();
});

it("only shows field errors in the submitted form and for unchanged values", () => {
  resetForms();
  const shape = { title: { type: "string" }, cover: { type: "string" } } as const;
  const submitted = { title: "old", cover: "cover.png" };
  const issues = [
    { path: ["title"], message: "Taken." },
    { path: ["cover"], message: "Not found." },
    { path: ["cover"], message: "Body issue.", body: true as const },
  ];

  openForm("a", { values: submitted, shape, label: "a" });
  openForm("b", { values: submitted, shape, label: "b" });
  setField("b", "title", "new");

  expect(showErrors("b", issues, submitted)).toEqual([issues[0], issues[2]]);
  expect(getForm("a")?.errors).toBeUndefined();
  expect(getForm("b")?.errors).toEqual([{ key: "cover", message: "Not found." }]);

  closeForm("b");
  expect(showErrors("b", issues, submitted)).toEqual(issues);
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
  showErrors(
    "a",
    [
      { path: ["shared", "de"], message: "Required" },
      { path: ["titles", 0, "en"], message: "Too short" },
      { path: ["titles", 0, "de"], message: "Required" },
    ],
    getForm("a")!.values,
  );
  expect(getForm("a")?.locale).toBe("en");
  setField("a", "titles", [{ en: "Title" }]);
  setFormLocale("a", "de");
  expect(getForm("a")?.errors?.map((error) => error.locale)).toEqual([undefined, "de"]);
  expect(getForm("a")?.values).toEqual({ titles: [{ en: "Title" }] });
});
