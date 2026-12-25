import "@tests/fixtures/client";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { FieldSchema } from "@/shared/field-schema";
import { FieldRenderer } from "@/client/components/editors/field-renderer";
import { OptionSelect } from "@/client/components/option-select";
import {
  dateInput,
  editedText,
  emptyValue,
  fieldsAlong,
  followKeys,
  getDefaultValue,
  isInvalid,
  newItem,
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
    ["file", { type: "file" }, "AssetField"],
    ["reference", { type: "reference", collection: "posts" }, "ReferenceField"],
    ["string", { type: "string" }, "StringField"],
    ["string (email)", { type: "string", format: "email" }, "StringField"],
    ["string (multiline)", { type: "string", multiline: true }, "StringField"],
    ["number", { type: "number" }, "NumberField"],
    ["boolean", { type: "boolean" }, "BooleanField"],
    ["date", { type: "date" }, "DateField"],
    ["enum", { type: "enum", options: ["a", "b"] }, "EnumField"],
    ["array", { type: "array", element: { type: "string" } }, "ListField"],
    ["array (structured)", { type: "array", element: { type: "object", shape: {} } }, "ListField"],
    ["tuple", { type: "tuple", items: [{ type: "string" }, { type: "number" }] }, "TupleField"],
    ["object", { type: "object", shape: { a: { type: "string" } } }, "ObjectField"],
    [
      "object (localized)",
      { type: "object", localized: true, shape: { de: { type: "string" } } },
      "LocalizedField",
    ],
    ["record", { type: "record", value: { type: "string" } }, "ListField"],
    ["record (structured)", { type: "record", value: { type: "object", shape: {} } }, "ListField"],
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

type Props = { onChange: (value: unknown) => void; children: unknown };
type Part = ReactElement<Props, (props: Props) => ReactElement<Props>>;

/** Runs one function component of an editor, to reach the handlers it gives its controls. */
const expand = (element: unknown): ReactElement<Props> => {
  const { type, props } = element as Part;

  return type(props);
};

it("reads a number input as the browser parses it, and an unparsable one as empty", () => {
  const changes: unknown[] = [];
  const field = FieldRenderer({
    schema: { type: "number" },
    value: undefined,
    onChange: (value) => changes.push(value),
    label: "Field",
  });
  const control = (expand(field).props.children as (control: object) => ReactElement<Props>)({});
  const edit = control.props.onChange as unknown as (event: { target: object }) => void;

  edit({ target: { valueAsNumber: 1000 } });
  edit({ target: { valueAsNumber: 1.9 } });
  edit({ target: { valueAsNumber: Number.NaN } });

  expect(changes).toEqual([1000, 1.9, undefined]);
});

it("keeps an explicit null in another slot of a tuple", () => {
  const changes: unknown[] = [];
  const field = FieldRenderer({
    schema: {
      type: "tuple",
      items: [{ type: "boolean", nullable: true, default: true }, { type: "string" }],
    },
    value: [null, "old"],
    onChange: (value) => changes.push(value),
    label: "Field",
  });
  const slots = (expand(field).props.children as ReactElement<{ children: Part[] }>).props.children;
  const slot = slots[1]?.props.children as Part | undefined;

  slot?.props.onChange("new");

  expect(changes).toEqual([[null, "new"]]);
});

it.each(["2026-01-03 04:05:06 +02:00", "2026-01-03T04:05:06+0200", "2026-01-03 04:05:06 +02"])(
  "edits %s in its own zone without discarding seconds",
  (value) => {
    const input = dateInput(value);

    expect(input.value).toBe("2026-01-03T04:05");
    expect(input.read("2026-01-03T04:15")).toBe("2026-01-03T04:15:06.000+02:00");
  },
);

it("asks to set a required value its control cannot show as missing", () => {
  expect(rendered({ type: "boolean" }, undefined)).toBe("UnsetField");
  expect(rendered({ type: "array", element: { type: "string" } }, undefined)).toBe("UnsetField");
  expect(rendered({ type: "boolean", default: true }, undefined)).toBe("BooleanField");
});

it("shows a value of another type as raw JSON", () => {
  expect(rendered({ type: "string" }, 2024)).toBe("FallbackField");
  expect(rendered({ type: "number" }, "5")).toBe("FallbackField");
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
  ) => ReactElement<{ children: (control: object) => ReactNode }>;
  const selectOf = (value: unknown) => {
    const element = FieldRenderer({ ...props, value }) as ReactElement<typeof props>;

    return render(element.props).props.children({}) as ReactElement<
      ComponentProps<typeof OptionSelect<number>>
    >;
  };
  const select = selectOf(1);

  expect(select.props.value).toBe(1);
  expect(select.props.options).toEqual([0, 1, 2, 3]);
  expect(selectOf(null).props.value).toBe(3);

  for (const index of select.props.options) select.props.onChange(index);

  expect(selected).toEqual(options);
});

it("offers no value as an option of an enum that may do without one", () => {
  const selected: unknown[] = [];
  const element = FieldRenderer({
    schema: { type: "enum", options: ["a"], optional: true },
    value: undefined,
    onChange: (value) => selected.push(value),
    label: "Choice",
  }) as ReactElement<{ onUnset?: () => void; onClear?: () => void }>;

  expect(element.props.onClear).toBeUndefined();

  element.props.onUnset?.();

  expect(selected).toEqual([undefined]);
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
