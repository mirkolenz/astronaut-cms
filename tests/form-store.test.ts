import { describe, expect, it } from "vitest";
import {
  closeForm,
  getForm,
  openForm,
  redo,
  resetForms,
  setField,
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
  expect(getForm("posts/a")?.errors).toEqual({
    author: "Not found.",
    items: "items[0].title: Required.",
  });

  setField("posts/a", "author", "elena");
  expect(getForm("posts/a")?.errors).toEqual({ items: "items[0].title: Required." });
});
