import { isRecord } from "@/shared/field-schema";
import { assert, describe, expect, it } from "vitest";
import { parseFrontmatter } from "astro/markdown";
import {
  parseContent,
  parseMultiEntryFile,
  serializeContent,
  serializeMultiEntryFile,
  type EntryOrigin,
} from "@/shared/content-parser";
import type { EntryFormat } from "@/shared/types";
import { TomlDate } from "smol-toml";

describe("multi-entry files", () => {
  it.each([
    { key: "id", extras: [], ids: ["first", "second"] },
    { key: "slug", extras: [{ slug: false }], ids: ["first", "false", "second"] },
  ])("overrides the copied entry's embedded $key with its new id", ({ key, extras, ids }) => {
    const file = parseMultiEntryFile(
      JSON.stringify([{ [key]: "first", title: "First" }, ...extras]),
      "json",
    );

    file.entries.set("second", { ...file.entries.get("first") });

    const written = parseMultiEntryFile(serializeMultiEntryFile(file, "json"), "json").entries;

    expect([...written.keys()]).toEqual(ids);
    expect(written.get("second")).toEqual({ [key]: "second", title: "First" });
  });

  // File order can be a collection's order, and an object would move integer-like
  // ids to the front.
  it("keeps file order for integer-like ids", () => {
    const { entries } = parseMultiEntryFile(JSON.stringify([{ id: 10 }, { id: 2 }]), "json");

    expect([...entries.keys()]).toEqual(["10", "2"]);
  });

  // Astro skips a `$schema` reference, so it is no entry, and a rewrite keeps it.
  it("keeps the file order of integer-like keys in an object layout", () => {
    const file = parseMultiEntryFile('{"b": {}, "2": {}, "1": {}}', "json");

    expect([...file.entries.keys()]).toEqual(["b", "2", "1"]);

    file.entries.set("2", { name: "Two" });

    expect(serializeMultiEntryFile(file, "json")).toMatch(/"b".*"2".*"1"/s);

    file.entries = new Map([...file.entries].reverse());

    expect(serializeMultiEntryFile(file, "json")).toMatch(/"1".*"2".*"b"/s);

    const numeric = parseMultiEntryFile("1: {}\n2: {}\n", "yaml");

    numeric.entries = new Map([...numeric.entries].reverse());

    expect(serializeMultiEntryFile(numeric, "yaml")).toBe("2: {}\n1: {}\n");
  });

  // Astro skips such items, so a rewrite would drop them for good.
  it("refuses to rewrite items that are no entry", () => {
    const file = parseMultiEntryFile('[{"id": "a"}, {"name": "B"}, {"id": "a"}]', "json");

    expect(() => serializeMultiEntryFile(file, "json")).toThrow(/\[1\]: The item has no id/);
  });

  it("keeps a $schema reference out of the entries", () => {
    const raw = JSON.stringify({ $schema: "./schema.json", a: { name: "A" } });
    const file = parseMultiEntryFile(raw, "json");

    expect([...file.entries.keys()]).toEqual(["a"]);
    expect(JSON.parse(serializeMultiEntryFile(file, "json"))).toEqual(JSON.parse(raw));
  });

  // A save rewrites the whole file, which must not cost the comments and blank
  // lines it left alone, inside an edited entry or around it.
  it("keeps YAML comments and blank lines", () => {
    const raw =
      "# Team\n\n- id: 1 # first\n  name: A\n\n- id: 2\n  # shown\n  name: B\n  role: x\n";
    const file = parseMultiEntryFile(raw, "yaml");

    expect(serializeMultiEntryFile(file, "yaml")).toBe(raw);

    file.entries.set("2", { id: 2, name: "Bee", role: "x" });

    expect(serializeMultiEntryFile(file, "yaml")).toBe(raw.replace("name: B", "name: Bee"));
  });

  it("keeps slug-based YAML comments with their entries when reordered", () => {
    const raw = "- slug: first # first\n  name: A\n- slug: second # second\n  name: B\n";
    const file = parseMultiEntryFile(raw, "yaml");

    file.entries = new Map([...file.entries].reverse());

    expect(serializeMultiEntryFile(file, "yaml")).toBe(
      "- slug: second # second\n  name: B\n- slug: first # first\n  name: A\n",
    );
  });

  it("preserves YAML values and number spellings when moving aliases before or across anchors", () => {
    const raw = `a: &shared
  amount: 12345678901234567890
b:
  <<: *shared # first amount
c: &shared
  amount: 20
`;
    const file = parseMultiEntryFile(raw, "yaml");
    const expected = [...file.entries].toReversed();
    file.entries = new Map(expected);

    const written = serializeMultiEntryFile(file, "yaml");

    expect(written).toContain("# first amount\n  amount: 12345678901234567890");
    expect([...parseMultiEntryFile(written, "yaml").entries]).toEqual(expected);
  });

  // The form knows nothing of comments, anchors and the spelling of numbers.
  it.each([
    { isCopy: true, ids: ["a", "b", "c"] },
    { isCopy: false, ids: ["c", "b"] },
  ])("writes an entry over the text it comes from, copied: $isCopy", ({ isCopy, ids }) => {
    const first = "\n  # one\n  n: 1.10\n  list: [] # none\n";
    const second = "# B\n- id: b\n  <<: *a\n  n: 0x1F\n";
    const head = "# Team\n\n# A\n- &a\n  id: ";
    const file = parseMultiEntryFile(`${head}a${first}${second}`, "yaml");
    const entries = new Map(
      ids.map((id) => [id, file.entries.get(id) ?? file.entries.get("a") ?? {}]),
    );
    const origin = { from: "a", id: "c", isCopy };

    const expanded = second.replace("<<: *a", "list: [] # none");

    expect(serializeMultiEntryFile({ ...file, entries, origin }, "yaml")).toBe(
      isCopy ? `${head}a${first}${expanded}- id: c${first}` : `${head}c${first}${expanded}`,
    );
  });

  it("copies a JSON entry with the spelling of its numbers", () => {
    const entry = (id: string) =>
      `  "${id}": {\n    "n": [\n      1.10,\n      12345678901234567890\n    ]\n  }`;
    const file = parseMultiEntryFile(`{\n${entry("a")}\n}\n`, "json");
    const origin = { from: "a", id: "b", isCopy: true };

    file.entries.set("b", { ...file.entries.get("a") });

    expect(serializeMultiEntryFile({ ...file, origin }, "json")).toBe(
      `{\n${entry("a")},\n${entry("b")}\n}\n`,
    );
  });
});

it("adds an integer-like id to a TOML file in the order it reads back", () => {
  const file = parseMultiEntryFile("[first]\nname = 'A'\n", "toml");

  file.entries.set("2026", { name: "B" });

  const written = serializeMultiEntryFile(file, "toml");

  expect([...parseMultiEntryFile(written, "toml").entries.keys()]).toEqual(["2026", "first"]);
});

it("refuses a file collection root that is neither a list nor a mapping", () => {
  for (const [raw, format] of [
    ['"text"', "json"],
    ["null", "json"],
    ["null\n", "yaml"],
    ["just text\n", "yaml"],
  ] as const) {
    expect(() => parseMultiEntryFile(raw, format), raw).toThrow(/list or a mapping/);
  }

  expect([...parseMultiEntryFile("# no entries yet\n", "yaml").entries]).toEqual([]);
  expect(() => parseContent("[1]", "json")).toThrow(/mapping of fields/);
});

// It is no blank line, so it needs the indentation its new place asks for.
it("writes a string with a line of a nonbreaking space at another indentation", () => {
  const space = String.fromCharCode(160);
  const file = parseMultiEntryFile(`a:\n t: "one\n  ${space}\n     two"\n n: 1\n`, "yaml");
  const entry = { ...file.entries.get("a"), n: 2 };

  file.entries.set("a", entry);

  const written = parseMultiEntryFile(serializeMultiEntryFile(file, "yaml"), "yaml");

  expect(written.entries.get("a")).toEqual(entry);
});

it("quotes a blank string where it cannot be written as in the source", () => {
  const file = parseMultiEntryFile("a:\n  t: >- # c\n  n: 1\n", "yaml");

  file.entries.set("a", { t: "", n: 2 });
  expect(serializeMultiEntryFile(file, "yaml")).toBe('a:\n  t: "" # c\n  n: 2\n');
});

it("refuses a cyclic YAML alias but reads a repeated one", () => {
  expect(() => parseContent("x: &x [*x]\n", "yaml")).toThrow(/circular alias/);
  expect(parseContent("a: &a [1]\nb: *a\n", "yaml").data).toEqual({ a: [1], b: [1] });
});

it("refuses TOML values that cannot be represented and leaves out undefined", () => {
  expect(() => serializeContent({ title: null }, "", "toml")).toThrow(/TOML cannot store/);
  expect(serializeContent({ title: undefined, count: 1 }, "", "toml")).toBe("count = 1\n");
  expect(() =>
    serializeMultiEntryFile(
      { layout: "object", entries: new Map([["first", { tags: ["a", null] }]]) },
      "toml",
    ),
  ).toThrow(/TOML cannot store/);

  const { data } = parseContent("published = 2026-01-01\n", "toml");
  expect(serializeContent(data, "", "toml")).toContain("published = 2026-01-01");
});

describe("rewriting a stored entry", () => {
  const save = (
    raw: string,
    format: EntryFormat,
    edit: (data: Record<string, unknown>) => void,
  ) => {
    const { data, body } = parseContent(raw, format);

    edit(data);

    return serializeContent(data, body, format, raw);
  };

  it.each<[EntryFormat, string]>([
    ["mdx", '---\ntitle: "Hello"\ntags:\n- a\n---\n\n# Body\n'],
    ["json", '{\n    "title": "Hello",\n    "tags": ["a", "b"]\n}'],
    ["yaml", "# Comment\ntitle: 'Hello'\ntags:\n- a\n"],
    ["toml", 'title = "Hello"   # comment\n'],
  ])("keeps an unchanged %s file as it is", (format, raw) => {
    expect(save(raw, format, () => {})).toBe(raw);
  });

  it("keeps YAML values and comments when the serializer chooses the layout", () => {
    const raw = "# Top\r\ntitle: Hi\r\ntags: [a, b] # tags\r\nat: '2024-01-01'\r\n";
    const written = save(raw, "yaml", (data) => (data.title = "a: b"));

    expect(written).toContain("# Top");
    expect(written).toContain("# tags");
    expect(parseContent(written, "yaml").data).toEqual({
      title: "a: b",
      tags: ["a", "b"],
      at: "2024-01-01",
    });
  });

  it("spells out YAML aliases when changing the document", () => {
    const raw = "a: &a\n  x: 1\nb:\n  <<: *a\nt: 1\n";

    expect(save(raw, "yaml", () => {})).toBe(raw);
    expect(save(raw, "yaml", (data) => (data.t = 2))).toBe(
      raw.replace("<<: *a", "x: 1").replace("t: 1", "t: 2"),
    );
    const expanded = save(raw, "yaml", (data) => delete data.a);

    expect(expanded).not.toContain("*a");
    expect(parseContent(expanded, "yaml").data).toEqual({ b: { x: 1 }, t: 1 });
  });

  it("keeps inherited numbers and comments when deleting an anchor or an inherited field", () => {
    const raw = "a: &a\n  x: 12345678901234567890\n  y: 1\nb:\n  <<: *a # merge\n  z: 1\n";

    const written = save(raw, "yaml", (data) => {
      delete data.a;
      assert(isRecord(data.b));
      delete data.b.y;
    });

    expect(written).toContain("# merge\n  x: 12345678901234567890");
    expect(parseContent(written, "yaml").data).toEqual({
      b: { x: Number("12345678901234567890"), z: 1 },
    });
  });

  it("saves next to a wrapped string of a list that is not indented", () => {
    const wrapped = 'tags:\n- one\n  two\n- "a\n  b"\nt: 1\n';

    expect(save(wrapped, "yaml", (data) => (data.t = 2))).toBe(
      'tags:\n  - one two\n  - "a b"\nt: 2\n',
    );
  });

  it("keeps the last JSON list on the line it was written on", () => {
    const written = save('{\n  "t": 1\n}\n', "json", (data) => (data.tags = ["a", "b"]));

    expect(save(written, "json", (data) => (data.t = 2))).toBe(written.replace("1", "2"));
  });

  it("keeps the spacing of YAML lists and mappings on one line", () => {
    const raw = "t: 1\nl: [a, { b: [1, 2] }]\n";

    expect(save(raw, "yaml", (data) => (data.t = 2))).toBe(raw.replace("t: 1", "t: 2"));
  });

  it("keeps a list's leading comment where YAML attaches it", () => {
    const raw = "items:\n  # all\n  - 1\n  - 2\n";

    expect(save(raw, "yaml", (data) => (data.items = [2, 1]))).toBe(
      "items:\n  # all\n  - 2\n  - 1\n",
    );
  });

  it("writes an edited JSON file with one line for what has one and fits", () => {
    const raw = '{"t": 1, "b": {"z": [], "2": ["a", {}], "1": [{"c": [1, 2]}]}}';
    const long = ["a".repeat(50), "b".repeat(50)];

    expect(save(raw, "json", (data) => (data.t = long))).toBe(`{
  "t": [
    "${long[0]}",
    "${long[1]}"
  ],
  "b": { "z": [], "2": ["a", {}], "1": [{ "c": [1, 2] }] }
}
`);

    const expanded = '{\n  "t": 1,\n  "l": [\n    1\n  ]\n}\n';

    expect(
      save(expanded, "json", (data) => Object.assign(data, { t: 2, n: [1], o: { a: 1 } })),
    ).toBe('{\n  "t": 2,\n  "l": [\n    1\n  ],\n  "n": [1],\n  "o": {\n    "a": 1\n  }\n}\n');
  });

  it("keeps the spelling of numbers nobody touched", () => {
    const json = '{\n  "t": 1,\n  "n": [\n    2.0,\n    1e5,\n    12345678901234567890\n  ]\n}\n';
    const yaml = "t: 1\nn:\n  - 2.0\n  - 1e5\n  - 12345678901234567890\n";

    for (const [raw, format] of [
      [json, "json"],
      [yaml, "yaml"],
    ] as const) {
      const edited = save(raw, format, (data) => {
        data.t = 1.5;
        assert(Array.isArray(data.n));
        data.n.shift();
      });

      expect(edited).toBe(raw.replace(/1(?=,?\n)/, "1.5").replace(/^.*2\.0,?\n/m, ""));
    }
  });

  it("keeps the line breaks of folded strings nobody touched", () => {
    const strings = [
      ">-\n    One.\n    Two.\n\n    Three.\n      more\n    Four.",
      ">\n    One.\n    Two.",
      "One.\n    Two.",
      "'One.\n\n    Two.'",
      '"One. \\\n    Two."',
    ];

    for (const string of strings) {
      const raw = `- id: a\n  text: ${string}\n  t: 1\n`;
      const file = parseMultiEntryFile(raw, "yaml");

      file.entries.set("a", { ...file.entries.get("a"), t: 2 });

      expect(serializeMultiEntryFile(file, "yaml")).toBe(raw.replace("t: 1", "t: 2"));
    }

    const unterminated = "t: 1\ntext: >-\n  One.\n  Two.";

    expect(save(unterminated, "yaml", (data) => (data.t = 2))).toBe(
      "t: 2\ntext: >-\n  One.\n  Two.\n",
    );
  });

  it.each([
    ["list", (id: string) => `- id: ${id}\n  t: 1\n`],
    ["mapping", (id: string) => `${id}:\n  t: 1\n`],
  ])("separates the entries of a %s as the file does", (_, entry) => {
    for (const gap of ["\n", ""]) {
      const write = (...ids: string[]) => `# Top\n\n${ids.map(entry).join(gap)}`;
      const rewrite = (ids: string[], origin?: EntryOrigin) => {
        const file = parseMultiEntryFile(write("a", "b", "c"), "yaml");
        const entries = new Map(ids.map((id) => [id, file.entries.get(id) ?? { t: 1 }]));

        return serializeMultiEntryFile({ ...file, entries, origin }, "yaml");
      };

      expect(rewrite(["b", "c"])).toBe(write("b", "c"));
      expect(rewrite(["c", "a", "b"])).toBe(write("c", "a", "b"));
      expect(rewrite(["a", "b", "c", "d"], { from: "a", id: "d", isCopy: true })).toBe(
        write("a", "b", "c", "d"),
      );
      expect(rewrite(["d", "a", "b", "c"]).split("\n\n")).toHaveLength(gap ? 5 : 2);
    }
  });

  it.each(["json", "yaml"] as const)(
    "keeps indistinguishable %s numbers in source order",
    (format) => {
      const raw = '{"numbers":[12345678901234567890,12345678901234567891]}';
      const written = save(raw, format, (data) => {
        assert(Array.isArray(data.numbers));
        data.numbers.shift();
      });

      expect(written).toContain("12345678901234567890");
      expect(written).not.toContain("12345678901234567891");
    },
  );

  it("replaces a file too broken to edit", () => {
    expect(serializeContent({ title: "Hey" }, "", "json", "{")).toBe('{\n  "title": "Hey"\n}\n');
  });

  it("uses Astro's frontmatter boundaries and preserves whitespace in final code lines", () => {
    const source = "--- # metadata\ntitle: Hello\n---\n\n    code \u00a0  \n";
    const { data, body } = parseContent(source, "md");

    expect(data).toEqual(parseFrontmatter(source).frontmatter);
    expect(body).toBe("    code \u00a0  ");

    const edited = serializeContent({ ...data, title: "After" }, body, "md", source);

    expect(parseFrontmatter(edited)).toMatchObject({
      frontmatter: { title: "After" },
      content: "\n\n    code \u00a0  \n",
    });
  });

  it.each(["json", "yaml"] as const)("tracks %s items across key and list order", (format) => {
    const source = '{"items":[{"name":"a","n":1.00},{"name":"b","n":2e0}]}';
    const items = [
      { n: 2, name: "b" },
      { n: 1, name: "a" },
    ];

    expect(serializeContent({ items }, "", format, source)).toMatch(/2e0.*1\.00/s);
  });

  it("writes no frontmatter that the file did not have", () => {
    expect(save("# Body\n", "md", () => {})).toBe("# Body\n");
  });

  // Such a body would be read as the frontmatter.
  it.each(["---\na: 1\n---\n\nText", "+++\na = 1\n+++\n\nText"])(
    "keeps a body that starts with a fence apart from no data",
    (body) => {
      const cleared = { title: undefined };

      for (const source of [undefined, "---\ntitle: Hi\n---\n", '+++\ntitle = "Hi"\n+++\n']) {
        const written = serializeContent(cleared, body, "md", source);

        expect(parseContent(written, "md")).toEqual({ data: {}, body });
        expect(save(written, "md", () => {})).toBe(written);
      }
    },
  );

  it("puts a blank line before the body and a newline after it", () => {
    const raw = "---\r\ntitle: Hi\r\n---\r\n\r\n\r\n    code\r\n\r\n# Body\r\n\r\n";
    const body = "    code\n\n# Body";

    expect(parseContent(raw, "mdx")).toEqual({ data: { title: "Hi" }, body });
    expect(serializeContent({ title: "Hey" }, body, "mdx", raw)).toBe(
      `---\ntitle: Hey\n---\n\n${body}\n`,
    );
    expect(serializeContent({ title: "Hi" }, "\r\nNew\r\n", "mdx", raw)).toBe(
      "---\ntitle: Hi\n---\n\nNew\n",
    );
    expect(serializeContent({}, "Body", "mdx", raw)).toBe("Body\n");
    expect(serializeContent({ title: "A" }, "", "md")).toBe("---\ntitle: A\n---\n");
  });

  it("reads and writes TOML frontmatter after blank lines", () => {
    const raw = '\n+++\ntitle = "Hi"\n+++\nBody\n';

    expect(parseContent(raw, "md")).toEqual({ data: { title: "Hi" }, body: "Body" });
    expect(save(raw, "md", (data) => (data.title = "Hey"))).toBe(
      '+++\ntitle = "Hey"\n+++\n\nBody\n',
    );
  });

  // Astro reads YAML with the timestamp tag and merge keys.
  it("quotes a new string that YAML would read as a date", () => {
    expect(serializeContent({ title: "2024-01-01" }, "", "yaml")).toBe('title: "2024-01-01"\n');
    expect(save("date: 2024-01-01\n", "yaml", (data) => (data.date = "2024-02-02"))).toBe(
      "date: 2024-02-02\n",
    );
    expect(parseContent("a: &a\n  x: 1\nb:\n  <<: *a\n", "yaml").data.b).toEqual({ x: 1 });

    expect(serializeContent({ at: new TomlDate("2024-01-01") }, "", "yaml", 'at: "2024"\n')).toBe(
      "at: 2024-01-01\n",
    );

    const raw = "at: 2024-01-01T10:00:00Z\n";

    expect(serializeContent({ at: new TomlDate("2024-01-01T10:00:00Z") }, "", "yaml", raw)).toBe(
      raw,
    );
    expect(serializeContent({ at: new TomlDate("2024-01-02") }, "", "yaml")).toBe(
      "at: 2024-01-02\n",
    );
  });

  // Each item of the old list is continued at most once.
  it("writes an item without an id in front of the others", () => {
    const raw = "items:\n  - id: a\n    t: 1\n  - id: b\n    t: 2\n";
    const written = save(raw, "yaml", (data) => {
      assert(Array.isArray(data.items));
      data.items.unshift({ t: 9 });
    });

    expect(parseContent(written, "yaml").data.items).toEqual([
      { t: 9 },
      { id: "a", t: 1 },
      { id: "b", t: 2 },
    ]);
  });
});
