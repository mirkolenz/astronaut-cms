import { describe, expect, it } from "vitest";
import {
  parseContent,
  parseMultiEntryFile,
  serializeContent,
  serializeMultiEntryFile,
} from "@/shared/content-parser";
import type { EntryFormat } from "@/shared/types";
import { TomlDate } from "smol-toml";

describe("multi-entry files", () => {
  // An array-backed file() collection keys its entries by an `id` field embedded in
  // each item, so the map key and the data can disagree. The key is the entry id,
  // and it has to win: duplicating an entry copies its data verbatim, embedded id
  // and all, and a file that came back with two identical ids would collapse to one
  // entry on the next read, taking the other's content with it.
  it("writes the map key as the id, overriding a stale embedded one", () => {
    const file = parseMultiEntryFile(JSON.stringify([{ id: "first", title: "First" }]), "json");

    file.entries.set("second", { ...file.entries.get("first") });

    const written = parseMultiEntryFile(serializeMultiEntryFile(file, "json"), "json").entries;

    expect([...written.keys()]).toEqual(["first", "second"]);
    expect(written.get("second")).toEqual({ id: "second", title: "First" });
  });

  it("keeps slug-only array entries visible and updates their slug on duplication", () => {
    const file = parseMultiEntryFile(
      JSON.stringify([{ slug: "first", title: "First" }, { slug: false }]),
      "json",
    );

    file.entries.set("second", { ...file.entries.get("first") });

    const written = parseMultiEntryFile(serializeMultiEntryFile(file, "json"), "json").entries;

    expect([...written.keys()]).toEqual(["first", "false", "second"]);
    expect(written.get("second")).toEqual({ slug: "second", title: "First" });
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

  it("keeps YAML comments of an object layout", () => {
    const raw = "a:\n  name: A\n\n# second\nb:\n  name: B # old\n";
    const file = parseMultiEntryFile(raw, "yaml");

    file.entries.set("b", { name: "Bee" });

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

// A save edits the stored file, so it changes only what the editor changed.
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

  it("keeps the quoting and list style of frontmatter", () => {
    const raw = "---\ntitle: \"Hello\"\nlede: 'Hi'\ntags:\n- a\n---\nBody\n";

    expect(save(raw, "mdx", (data) => (data.lede = "Hey"))).toBe(raw.replace("Hi", "Hey"));
  });

  it("keeps the formatting of untouched JSON", () => {
    const raw = '{\n    "title": "Hello",\n    "tags": ["a", "b"]\n}';

    expect(save(raw, "json", (data) => (data.title = "Hey"))).toBe(raw.replace("Hello", "Hey"));
  });

  it("replaces a file too broken to edit", () => {
    expect(serializeContent({ title: "Hey" }, "", "json", "{")).toBe('{\n  "title": "Hey"\n}\n');
  });

  it("writes no frontmatter that the file did not have", () => {
    expect(save("# Body\n", "md", () => {})).toBe("# Body\n");
  });

  // The editor hands back its body trimmed.
  it("keeps the layout around the body and the line endings", () => {
    const raw = "---\ntitle: Hi\n---\n\n# Body\n";

    expect(serializeContent({ title: "Hey" }, "# Body", "mdx", raw)).toBe(raw.replace("Hi", "Hey"));
    expect(serializeContent({}, "# Body", "mdx", raw)).toBe("# Body\n");
    expect(serializeContent({ title: "A" }, "Body", "md")).toBe("---\ntitle: A\n---\n\nBody\n");

    const crlf = raw.replaceAll("\n", "\r\n");

    expect(serializeContent({ title: "Hey" }, "# Body", "md", crlf)).toBe(
      crlf.replace("Hi", "Hey"),
    );
  });

  it("reads and writes TOML frontmatter after blank lines", () => {
    const raw = '\n+++\ntitle = "Hi"\n+++\nBody\n';

    expect(parseContent(raw, "md")).toEqual({ data: { title: "Hi" }, body: "Body\n" });
    expect(save(raw, "md", (data) => (data.title = "Hey"))).toBe(raw.replace("Hi", "Hey"));
  });

  // Astro reads YAML with the timestamp tag and merge keys.
  it("quotes a new string that YAML would read as a date", () => {
    expect(serializeContent({ title: "2024-01-01" }, "", "yaml")).toBe('title: "2024-01-01"\n');
    expect(save("date: 2024-01-01\n", "yaml", (data) => (data.date = "2024-02-02"))).toBe(
      "date: 2024-02-02\n",
    );
    expect(parseContent("a: &a\n  x: 1\nb:\n  <<: *a\n", "yaml").data.b).toEqual({ x: 1 });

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
    const written = save(raw, "yaml", (data) => (data.items as unknown[]).unshift({ t: 9 }));

    expect(parseContent(written, "yaml").data.items).toEqual([
      { t: 9 },
      { id: "a", t: 1 },
      { id: "b", t: 2 },
    ]);
  });
});
