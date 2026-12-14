import { expect, it } from "vitest";
import { contentEntries } from "@/integration/content-files";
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
    {
      posts: {
        name: "posts",
        type: "content",
        schema: null,
        loaderType: "glob",
        loaderPattern: "**/*.md",
        loaderBase: "src/content/posts",
        loaderFileName: null,
        sort: { by: "id" },
        i18n: null,
        fixedEntries: null,
      },
    },
    {},
  );

  expect(entries.map((entry) => entry.file)).toEqual(["src/content/posts/a.md"]);
  expect(problems).toEqual([expect.stringMatching(/^src\/content\/posts\/b\.md: /)]);
});
