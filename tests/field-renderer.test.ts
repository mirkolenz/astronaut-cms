import { Children, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { FieldSchema } from "@/shared/field-schema";
import { RichTextSource } from "@/client/components/editors/rich-text-editor";
import { FieldRenderer } from "@/client/components/editors/field-renderer";
import {
  dateInput,
  editedText,
  emptyValue,
  fieldsAlong,
  followKeys,
  getDefaultValue,
  setAt,
  switchVariant,
} from "@/client/lib/field-values";

// The enum editor reads its placeholder from the translations, which need no provider here.
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: () => "" }),
}));

// FieldRenderer dispatches each FieldSchema variant to a dedicated editor and
// uses no hooks itself, so we can call it as a plain function and read which
// component it returned. This guards the switch: a new FieldSchema type added
// without a matching case silently falls through to the raw FallbackField, and
// that regression shows up here as the wrong component name.
function rendered(schema: FieldSchema, value: unknown): string {
  const element = FieldRenderer({ schema, value, onChange: () => {}, label: "Field" });

  return ((element as ReactElement).type as { name: string }).name;
}

const dispatch = (schema: FieldSchema) => rendered(schema, getDefaultValue(schema));

describe("FieldRenderer dispatch", () => {
  const cases: [string, FieldSchema, string][] = [
    ["image", { type: "image" }, "ImageField"],
    ["file", { type: "file" }, "FileField"],
    ["reference", { type: "reference", collection: "posts" }, "ReferenceField"],
    ["string", { type: "string" }, "StringField"],
    ["string (email)", { type: "string", format: "email" }, "StringField"],
    ["string (multiline)", { type: "string", multiline: true }, "StringField"],
    ["number", { type: "number" }, "NumberField"],
    ["boolean", { type: "boolean" }, "BooleanField"],
    ["date", { type: "date" }, "DateField"],
    ["enum", { type: "enum", options: ["a", "b"] }, "EnumField"],
    ["array", { type: "array", element: { type: "string" } }, "ArrayField"],
    [
      "array (structured)",
      { type: "array", element: { type: "object", shape: {} } },
      "CollectionRow",
    ],
    ["tuple", { type: "tuple", items: [{ type: "string" }, { type: "number" }] }, "TupleField"],
    ["object", { type: "object", shape: { a: { type: "string" } } }, "ObjectField"],
    [
      "object (localized)",
      { type: "object", localized: true, shape: { de: { type: "string" } } },
      "LocalizedField",
    ],
    ["record", { type: "record", value: { type: "string" } }, "RecordField"],
    [
      "record (structured)",
      { type: "record", value: { type: "object", shape: {} } },
      "CollectionRow",
    ],
    [
      "discriminated union",
      {
        type: "union",
        discriminator: "kind",
        variants: [
          { type: "object", shape: { kind: { type: "literal", value: "a" } } },
          { type: "object", shape: { kind: { type: "literal", value: "b" } } },
        ],
      },
      "UnionField",
    ],
  ];

  it.each(cases)("renders a dedicated editor for %s", (_label, schema, expected) => {
    expect(dispatch(schema)).toBe(expected);
  });

  it("falls back to the raw editor only for unsupported shapes", () => {
    expect(dispatch({ type: "literal", value: "x" })).toBe("LiteralField");
    expect(dispatch({ type: "unknown" })).toBe("FallbackField");
    expect(rendered({ type: "date" }, "2026-02-30")).toBe("FallbackField");
    // A plain (non-discriminated) union has no selector key, so it degrades too.
    expect(dispatch({ type: "union", variants: [{ type: "string" }, { type: "number" }] })).toBe(
      "FallbackField",
    );
  });
});

it.each(["2026-01-03 04:05:06 +02:00", "2026-01-03T04:05:06+0200", "2026-01-03 04:05:06 +02"])(
  "edits %s in its own zone without discarding seconds",
  (value) => {
    const input = dateInput(value);

    expect(input.value).toBe("2026-01-03T04:05");
    expect(input.read("2026-01-03T04:15")).toBe("2026-01-03T04:15:06.000+02:00");
  },
);

it("retries the visual editor without replacing the repaired Markdown", () => {
  const setFailedValue = vi.fn();
  const onChange = vi.fn();
  const source = RichTextSource({ value: "<broken>", setFailedValue, onChange });
  const [input, retry] = source.props.children as [
    ReactElement<{ onChange: (event: { target: { value: string } }) => void }>,
    ReactElement<{ onClick: () => void }>,
  ];

  input.props.onChange({ target: { value: "**fixed**" } });
  expect(setFailedValue).toHaveBeenLastCalledWith("**fixed**");
  retry.props.onClick();
  expect(setFailedValue).toHaveBeenLastCalledWith(undefined);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("**fixed**");
});

it("asks to set a required value its control cannot show as missing", () => {
  expect(rendered({ type: "boolean" }, undefined)).toBe("UnsetField");
  expect(rendered({ type: "array", element: { type: "string" } }, undefined)).toBe("UnsetField");
  expect(rendered({ type: "boolean", default: true }, undefined)).toBe("BooleanField");
});

it("shows a value of another type as raw JSON", () => {
  expect(rendered({ type: "string" }, 2024)).toBe("FallbackField");
  expect(rendered({ type: "number" }, "5")).toBe("FallbackField");
});

it("empties a field so that its default stays away and an item keeps a value", () => {
  expect(emptyValue({ type: "string" })).toBeUndefined();
  expect(emptyValue({ type: "string", optional: true })).toBeUndefined();
  expect(emptyValue({ type: "string", default: "x" })).toBe("");
  expect(emptyValue({ type: "string", nullable: true })).toBeNull();
  expect(emptyValue({ type: "string", optional: true }, true)).toBe("");
});

it("finds the one text a change types into, and no other change", () => {
  expect(editedText("a", "ab")).toEqual([]);
  expect(editedText(["a", "b"], ["a", "bc"])).toEqual([1]);
  expect(editedText({ x: { y: "a" } }, { x: { y: "ab" } })).toEqual(["x", "y"]);
  expect(editedText(["a"], ["a", ""])).toBeUndefined();
  expect(editedText(["a", "b"], ["b", "a"])).toBeUndefined();
  expect(editedText(false, true)).toBeUndefined();
});

it("keeps enum options with identical labels distinct and preserves their value types", () => {
  const options = ["1", 1, true, null];
  const selected: unknown[] = [];
  const props = {
    schema: { type: "enum", options } satisfies FieldSchema,
    value: 1,
    onChange: (value: unknown) => selected.push(value),
    label: "Choice",
  };
  const editor = FieldRenderer(props) as ReactElement<typeof props>;
  const render = editor.type as (
    value: typeof editor.props,
  ) => ReactElement<{ children: (id: string) => ReactNode }>;
  const selectOf = (value: unknown) => {
    const element = FieldRenderer({ ...props, value }) as ReactElement<typeof props>;
    const field = render(element.props);

    return field.props.children("id") as ReactElement<{
      value: string;
      onValueChange: (index: string) => void;
      children: ReactNode;
    }>;
  };

  const select = selectOf(1);
  const content = Children.toArray(select.props.children)[1] as ReactElement<{
    children: ReactNode;
  }>;
  const items = Children.toArray(content.props.children) as ReactElement<{ value: string }>[];

  expect(select.props.value).toBe("1");
  expect(items.map((item) => item.props.value)).toEqual(["0", "1", "2", "3"]);
  expect(selectOf(null).props.value).toBe("3");

  for (const index of ["0", "1", "2", "3"]) select.props.onValueChange(index);

  expect(selected).toEqual(options);
});

describe("getDefaultValue", () => {
  it("returns an empty string when there is no schema", () => {
    expect(getDefaultValue()).toBe("");
  });

  it("prefers an explicit default, then null for optional/nullable", () => {
    expect(getDefaultValue({ type: "number", default: 7 })).toBe(7);
    expect(getDefaultValue({ type: "string", optional: true })).toBeNull();
    expect(getDefaultValue({ type: "string", nullable: true })).toBeNull();
  });

  it("produces a typed default per primitive", () => {
    expect(getDefaultValue({ type: "string" })).toBe("");
    expect(getDefaultValue({ type: "number" })).toBe(0);
    expect(getDefaultValue({ type: "boolean" })).toBe(false);
    expect(getDefaultValue({ type: "enum", options: ["a", "b"] })).toBe("a");
    expect(getDefaultValue({ type: "enum", options: [null, 1] })).toBeNull();
    expect(getDefaultValue({ type: "literal", value: "x" })).toBe("x");
    expect(typeof getDefaultValue({ type: "date" })).toBe("string");
  });

  it("builds a full-length default for a tuple", () => {
    expect(
      getDefaultValue({ type: "tuple", items: [{ type: "string" }, { type: "number" }] }),
    ).toEqual(["", 0]);
  });

  it("omits optional keys from an object default", () => {
    expect(
      getDefaultValue({
        type: "object",
        shape: { a: { type: "string" }, b: { type: "number", optional: true } },
      }),
    ).toEqual({ a: "" });
  });

  it("uses the first variant for a union default", () => {
    expect(
      getDefaultValue({ type: "union", variants: [{ type: "number" }, { type: "string" }] }),
    ).toBe(0);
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
    size: "",
  });
});
