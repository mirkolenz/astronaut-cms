import "@tests/fixtures/client";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import en from "@/client/i18n/locales/en";
import { describe, expect, it, vi } from "vitest";
import type { FieldSchema } from "@/shared/field-schema";
import { FieldRenderer } from "@/client/components/editors/field-renderer";
import type { OptionSelect } from "@/client/components/option-select";
import {
  dateInput,
  editedText,
  emptyValue,
  fieldsAlong,
  followKeys,
  getDefaultValue,
  isInvalid,
  newItem,
  newRecord,
  setAt,
  switchVariant,
} from "@/client/lib/field-values";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: (messages: typeof en) => string) => key(en) }),
}));

// Capture the controls a render offers, so the tests can edit them without a DOM.
type InputTarget = Pick<HTMLInputElement, "value" | "valueAsNumber">;
const input = vi.fn(
  ({
    type,
    value,
    placeholder,
    readOnly,
  }: {
    type: string;
    value: string | number;
    placeholder?: string;
    readOnly?: boolean;
    onChange?: (event: { target: InputTarget }) => void;
  }) => createElement("input", { type, defaultValue: value, placeholder, readOnly }),
);
const select = vi.fn(({ options, optionLabel }: ComponentProps<typeof OptionSelect<number>>) =>
  createElement(
    "select",
    {},
    options.map((index) => createElement("option", { key: index }, optionLabel?.(index))),
  ),
);

vi.mock("@/client/components/ui/input", () => ({
  Input: (props: Parameters<typeof input>[0]) => input(props),
}));
vi.mock("@/client/components/option-select", () => ({
  OptionSelect: (props: ComponentProps<typeof OptionSelect<number>>) => select(props),
}));

function render(schema: FieldSchema, value: unknown, onChange = (_value: unknown) => {}) {
  input.mockClear();
  select.mockClear();

  return renderToStaticMarkup(
    createElement(FieldRenderer, { schema, value, onChange, label: "Field" }),
  );
}

const dispatch = (schema: FieldSchema) => render(schema, getDefaultValue(schema));

it("falls back to the raw editor only for unsupported shapes", () => {
  expect(dispatch({ type: "literal", value: "x" })).toContain('readOnly=""');
  expect(dispatch({ type: "unknown" })).toContain('rows="3"');
  expect(render({ type: "date" }, "2026-02-30")).toContain('rows="3"');
  // A plain (non-discriminated) union has no selector key, so it degrades too.
  expect(dispatch({ type: "union", variants: [{ type: "string" }, { type: "number" }] })).toContain(
    'rows="3"',
  );
});

it("reads a number input as the browser parses it, and an unparsable one as empty", () => {
  const change = vi.fn();

  render({ type: "number" }, undefined, change);

  for (const value of ["1000", "1.9", ""]) {
    input.mock.lastCall?.[0].onChange?.({
      target: { value, valueAsNumber: Number.parseFloat(value) },
    });
  }

  expect(change.mock.calls).toEqual([[1000], [1.9], [undefined]]);
});

it("keeps an explicit null in another slot of a tuple", () => {
  const change = vi.fn();
  render(
    {
      type: "tuple",
      items: [{ type: "boolean", nullable: true, default: true }, { type: "string" }],
    },
    [null, "old"],
    change,
  );

  input.mock.lastCall?.[0].onChange?.({ target: { value: "new", valueAsNumber: Number.NaN } });

  expect(change).toHaveBeenCalledExactlyOnceWith([null, "new"]);
});

it.each(["2026-01-03 04:05:06 +02:00", "2026-01-03T04:05:06+0200", "2026-01-03 04:05:06 +02"])(
  "edits %s in its own zone without discarding seconds",
  (value) => {
    const input = dateInput(value);

    expect(input.value).toBe("2026-01-03T04:05");
    expect(input.read("2026-01-03T04:15")).toBe("2026-01-03T04:15:06.000+02:00");
  },
);

it("shows the day of a date in another spelling than ISO", () => {
  expect(dateInput("Jul 08 2022")).toMatchObject({ type: "date", value: "2022-07-08" });
  expect(dateInput("next week").value).toBe("");
});

it("keeps the instant of a timestamp in another spelling than ISO", () => {
  const value = "Jul 08 2022 23:15:32 +0200";
  const input = dateInput(value);

  expect(input.type).toBe("datetime-local");
  expect(new Date(input.read(input.value))).toEqual(new Date(value));
});

it("starts a record of a list with the id its schema asks for", () => {
  const shape = { id: { type: "string" }, name: { type: "string" } } as const;

  expect(newRecord(shape, "zoe", "array")).toEqual({ id: "zoe" });
  expect(newRecord({ name: shape.name }, "zoe", "array")).toEqual({});
  expect(newRecord(shape, "zoe", "object")).toEqual({});
});

it("asks to set a required value its control cannot show as missing", () => {
  expect(render({ type: "boolean" }, undefined)).toContain("Set value");
  expect(render({ type: "array", element: { type: "string" } }, undefined)).toContain("Set value");
  expect(render({ type: "boolean", default: true }, undefined)).toContain('role="switch"');
});

it("shows a value of another type as raw JSON", () => {
  expect(render({ type: "string" }, 2024)).toContain('rows="3"');
  expect(render({ type: "number" }, "5")).toContain('rows="3"');
});

it("empties a field so that its default stays away and an item keeps its place", () => {
  expect(emptyValue({ type: "string" })).toBeUndefined();
  expect(emptyValue({ type: "string", optional: true })).toBeUndefined();
  expect(emptyValue({ type: "string", default: "x" })).toBe("");
  expect(emptyValue({ type: "string", nullable: true })).toBeNull();
  expect(emptyValue({ type: "string" }, true)).toBeNull();
});

it("finds the one text a change types into, and no other change", () => {
  expect(editedText("a", "ab")).toEqual([]);
  expect(editedText(["a", "b"], ["a", "bc"])).toEqual([1]);
  expect(editedText({ x: { y: "a" } }, { x: { y: "ab" } })).toEqual(["x", "y"]);
  expect(editedText({ x: {} }, { x: { y: "a" } })).toEqual(["x", "y"]);
  expect(editedText([null], ["a"])).toEqual([0]);
  expect(editedText(["a"], ["a", "b"])).toBeUndefined();
  expect(editedText(["a", "b"], ["b", "a"])).toBeUndefined();
  expect(editedText(false, true)).toBeUndefined();
});

it("keeps enum options with identical labels distinct and preserves their value types", () => {
  const options = ["1", 1, true, null];
  const change = vi.fn();
  const schema = { type: "enum", options } satisfies FieldSchema;

  render(schema, 1, change);
  const control = select.mock.lastCall?.[0];

  expect(control?.value).toBe(1);

  for (const index of control?.options ?? []) control?.onChange(index);

  expect(change.mock.calls).toEqual(options.map((value) => [value]));
  render(schema, null);
  expect(select.mock.lastCall?.[0].value).toBe(3);
});

it("offers an unset option for an optional enum", () => {
  const change = vi.fn();
  const markup = render({ type: "enum", options: ["a"], optional: true }, undefined, change);
  const control = select.mock.lastCall?.[0];

  expect(markup).toContain("Not set");
  if (control?.value != null) control.onChange(control.value);
  expect(change).toHaveBeenCalledExactlyOnceWith(undefined);
});

describe("getDefaultValue", () => {
  it("prefers an explicit default, then null where that is a value", () => {
    expect(getDefaultValue({ type: "number", default: 7 })).toBe(7);
    expect(getDefaultValue({ type: "string", default: "" })).toBe("");
    expect(getDefaultValue({ type: "image", default: "" })).toBeUndefined();
    expect(getDefaultValue({ type: "string", optional: true })).toBeUndefined();
    expect(getDefaultValue({ type: "string", nullable: true })).toBeNull();
  });

  it("leaves out what shows that it has no value, so a save is refused until it has one", () => {
    const shape = {
      street: { type: "string" },
      photo: { type: "image" },
      size: { type: "enum", options: ["a", "b"] },
      listed: { type: "boolean" },
      tags: { type: "array", element: { type: "string" } },
      note: { type: "string", optional: true },
      pair: { type: "tuple", items: [{ type: "string" }, { type: "boolean" }] },
    } satisfies Record<string, FieldSchema>;

    expect(getDefaultValue({ type: "object", shape })).toEqual({
      listed: false,
      tags: [],
      pair: [null, false],
    });
    expect(isInvalid(shape.tags, [newItem(shape.tags.element)])).toBe(true);
    expect(isInvalid(shape.tags, [""])).toBe(false);
  });

  it("starts a union as a variant its tag tells apart", () => {
    const union: FieldSchema = {
      type: "union",
      discriminator: "kind",
      variants: [
        {
          type: "object",
          shape: { kind: { type: "enum", options: ["a", "b"] }, title: { type: "string" } },
        },
      ],
    };

    expect(getDefaultValue(union)).toEqual({ kind: "a" });
  });
});

describe("value paths", () => {
  const shape: Record<string, FieldSchema> = {
    links: {
      type: "array",
      element: { type: "object", shape: { tags: { type: "record", value: { type: "string" } } } },
    },
  };
  const values = { links: [{ tags: { a: "x" } }] };

  it("follows a path through lists and records, and nowhere past them", () => {
    expect(
      fieldsAlong(shape, values, ["links", 0, "tags", "a"])?.map((step) => step.value),
    ).toEqual([values.links, values.links[0], { a: "x" }, "x"]);
    expect(fieldsAlong(shape, values, ["links", 1])).toBeUndefined();
  });

  it("sets a value at a path, copying only what lies on the way", () => {
    const next = setAt(values.links, [0, "tags", "a"], "y");

    expect(next).toEqual([{ tags: { a: "y" } }]);
    expect(values.links[0]?.tags.a).toBe("x");
  });
});

describe("followKeys", () => {
  it("keeps keys with items through moves and edits, and gives new items new ones", () => {
    const before = followKeys([], ["a", "b", "c"]);
    const [a, b, c] = before.map(({ key }) => key);

    expect(followKeys(before, ["a", "b", "c"])).toBe(before);
    expect(followKeys(before, ["c", "a", "b"]).map(({ key }) => key)).toEqual([c, a, b]);
    expect(followKeys(before, ["a", "x", "c"]).map(({ key }) => key)).toEqual([a, b, c]);
    expect(
      followKeys(before, ["a", "c", "d"])
        .map(({ key }) => key)
        .slice(0, 2),
    ).toEqual([a, c]);
  });

  it("keeps an edited item's key when it was equal to a later item", () => {
    const before = followKeys([], ["", ""]);

    expect(followKeys(before, ["a", ""]).map(({ key }) => key)).toEqual(
      before.map(({ key }) => key),
    );
  });
});

it("keeps the values both variants take alike when switching a union's variant", () => {
  const union: Extract<FieldSchema, { type: "union" }> = {
    type: "union",
    discriminator: "kind",
    variants: [
      {
        type: "object",
        shape: {
          kind: { type: "literal", value: "a" },
          title: { type: "string" },
          size: { type: "number" },
        },
      },
      {
        type: "object",
        shape: {
          kind: { type: "literal", value: "b" },
          title: { type: "string" },
          size: { type: "string" },
        },
      },
    ],
  };

  expect(switchVariant(union, { kind: "a", title: "T", size: 2 }, 1)).toEqual({
    kind: "b",
    title: "T",
  });
});
