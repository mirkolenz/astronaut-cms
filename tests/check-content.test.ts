import { afterEach, expect, it, vi } from "vitest";
import { checkContent } from "@/integration/check-content";
import type { ContentEntry } from "@/integration/content-files";
import { repoMedia, s3Media } from "@tests/fixtures/media";
import { project } from "@tests/fixtures/project";

it("rejects asset references that the generated loader cannot resolve", async () => {
  const root = project({
    "src/assets/photo.pdf": "document",
    "src/assets/logo.svg": "<svg/>",
    "src/assets/.secret.txt": "hidden",
    "src/outside.png": "outside",
  });
  const entry: ContentEntry = {
    collection: {
      name: "pages",
      type: "content",
      schema: null,
      loaderType: "glob",
      loaderPattern: "**/*.mdx",
      loaderBase: "src/content/pages",
      loaderFileName: null,
      sort: { by: "id" },
      i18n: null,
      fixedEntries: null,
    },
    file: "src/content/pages/home.mdx",
    scope: "frontmatter",
    data: {},
    body: {
      diagnostics: [],
      images: [],
      leaves: [
        { kind: "image", value: "/src/assets/photo.pdf", path: ["Figure.src"] },
        { kind: "file", value: "/src/assets", path: ["Download.src"] },
        { kind: "image", value: "/src/assets/logo.svg", path: ["Logo.src"] },
        { kind: "file", value: "/src/assets/.secret.txt", path: ["Secret.src"] },
        { kind: "image", value: "/src/assets/../outside.png", path: ["Outside.src"] },
      ],
    },
  };

  const { problems } = await checkContent([entry], root, repoMedia());

  expect(problems).toHaveLength(4);
  expect(problems[0]).toContain("Figure.src");
  expect(problems[1]).toContain("Download.src");
  expect(problems[2]).toContain("Secret.src");
  expect(problems[3]).toContain("Outside.src");
});

afterEach(() => vi.restoreAllMocks());

it("treats only a 404 from the bucket as a missing file", async () => {
  const entry = (value: string): ContentEntry => ({
    collection: {
      name: "pages",
      type: "content",
      schema: null,
      loaderType: "glob",
      loaderPattern: "**/*.md",
      loaderBase: "src/content/pages",
      loaderFileName: null,
      sort: { by: "id" },
      i18n: null,
      fixedEntries: null,
    },
    file: "src/content/pages/home.md",
    scope: "frontmatter",
    data: {},
    body: { diagnostics: [], images: [], leaves: [{ kind: "file", value, path: ["Doc.src"] }] },
  });
  const url = "https://cdn.example.com/a.pdf";
  const fetch = vi.spyOn(globalThis, "fetch");

  fetch.mockResolvedValue(new Response(null, { status: 404 }));
  await expect(checkContent([entry(url)], project({}), s3Media())).resolves.toMatchObject({
    problems: [expect.stringContaining("a.pdf")],
  });

  fetch.mockResolvedValue(new Response(null, { status: 503 }));
  await expect(checkContent([entry(url)], project({}), s3Media())).rejects.toThrow(
    "a.pdf: HEAD 503",
  );
});
