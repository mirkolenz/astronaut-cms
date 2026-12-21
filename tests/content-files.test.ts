import { expect, it } from "vitest";
import { missingFixedEntries } from "@/integration/check-content";
import { contentEntries } from "@/integration/content-files";
import { findFixedEntries, type CollectionManifestEntry } from "@/shared/types";
import { globCollection } from "@tests/fixtures/collections";
import { project } from "@tests/fixtures/project";

it("reads a file collection whose literal filename contains glob characters", () => {
  const root = project({ "src/data/team[2026].json": '[{"id":"alice","name":"Alice"}]' });
  const entries = contentEntries(
    root,
    {
      team: {
        name: "team",
        type: "data",
        schema: null,
        loaderType: "file",
        loaderPattern: null,
        loaderBase: null,
        loaderFileName: "src/data/team[2026].json",
        sort: { by: "id" },
        i18n: null,
        fixedEntries: null,
      },
    },
    {},
  );

  expect(entries).toMatchObject({
    entries: [
      { file: "src/data/team[2026].json", scope: 'entry "alice"', data: { name: "Alice" } },
    ],
    problems: [],
  });
});

it("reports a file that does not parse by its path and reads the rest", () => {
  const root = project({
    "src/content/posts/a.md": "---\ntitle: A\n---\n",
    "src/content/posts/b.md": "---\ntitle: [\n---\n",
  });
  const { entries, problems } = contentEntries(
    root,
    { posts: globCollection("**/*.md", "src/content/posts") },
    {},
  );

  expect(entries.map((entry) => entry.file)).toEqual(["src/content/posts/a.md"]);
  expect(problems).toEqual([expect.stringMatching(/^src\/content\/posts\/b\.md: /)]);
});

const fileCollection = (loaderFileName: string): CollectionManifestEntry => ({
  name: "team",
  type: "data",
  schema: null,
  loaderType: "file",
  loaderPattern: null,
  loaderBase: null,
  loaderFileName,
  sort: { by: "id" },
  i18n: null,
  fixedEntries: null,
});

it("reports the items of a file collection that are no entry", () => {
  const root = project({ "src/team.json": '[{"id":"a"},{"id":"a"},{"name":"x"}]' });
  const { entries, problems } = contentEntries(root, { team: fileCollection("src/team.json") }, {});

  expect(entries).toHaveLength(1);
  expect(problems).toEqual([
    expect.stringContaining("src/team.json: [1]: "),
    expect.stringContaining("src/team.json: [2]: "),
  ]);
});

it("does not report a fixed entry missing whose file does not parse", () => {
  const root = project({ "src/content/firma.yml": "name: [" });
  const firma = globCollection("firma.yml", "src/content", { name: "firma", type: "data" });
  const collections = {
    firma: { ...firma, fixedEntries: findFixedEntries(firma) },
  };
  const { entries, problems, unreadable } = contentEntries(root, collections, {});

  expect(problems).toHaveLength(1);
  expect(missingFixedEntries(collections, entries, unreadable).required).toEqual([]);
});
