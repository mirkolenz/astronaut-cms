import { join } from "pathe";
import { expect, it } from "vitest";
import { findConfig } from "@/integration/config-files";
import { loadConfigs } from "@/integration/load-config";
import { project } from "@tests/fixtures/project";

const warn = () => {};

it("follows Astro's site and collection config precedence", () => {
  const root = project({
    "astro.config.mts": "",
    "astro.config.ts": "",
    "content.config.tsx": "",
    "content.config.ts": "",
    "content.config.mts": "",
  });

  expect(findConfig(root, "astro.config")).toBe(join(root, "astro.config.ts"));
  expect(findConfig(root, "content.config")).toBe(join(root, "content.config.mts"));
});

it("lowers a file collection with a parser or format of its own to a source collection", async () => {
  for (const path of ["src/publications.bib", "src/data.json"]) {
    const root = project({
      "src/content.config.ts": `export const collections = { records: {
        loader: { __cmsFileName: "${path}", __cmsCustomParser: ${path.endsWith(".json") ? "JSON.parse" : "undefined"} },
      } };`,
    });
    const { collections } = await loadConfigs(
      root,
      { content: join(root, "src/content.config.ts"), cms: null },
      null,
      warn,
    );

    expect(collections.records).toMatchObject({
      loaderType: "source",
      loaderFileName: path,
    });
  }
});

it("refuses to sort a source collection by file", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { records: { loader: { __cmsFileName: "src/publications.bib" } } };`,
    "src/cms.config.ts": `export const collections = { records: { sort: { by: "file" } } };`,
  });

  await expect(
    loadConfigs(
      root,
      { content: join(root, "src/content.config.ts"), cms: join(root, "src/cms.config.ts") },
      null,
      warn,
    ),
  ).rejects.toThrow('"records" cannot sort by file');
});

it("leaves out a collection whose loader the CMS cannot mirror, and says so", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = {
  jobs: { loader: { __cmsPattern: "**/*.md" } },
  docs: { loader: { name: "docs", load: async () => {} } },
};`,
  });
  const warnings: string[] = [];
  const { collections } = await loadConfigs(
    root,
    { content: join(root, "src/content.config.ts"), cms: null },
    null,
    (message) => warnings.push(message),
  );

  expect(Object.keys(collections)).toEqual(["jobs"]);
  expect(warnings).toEqual([expect.stringContaining('"docs"')]);
});

it("carries a collection's label and description into the manifest", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const collections = { jobs: { label: "Jobs", description: "Open positions." } };`,
  });

  const { collections } = await loadConfigs(
    root,
    {
      content: join(root, "src/content.config.ts"),
      cms: join(root, "src/cms.config.ts"),
    },
    null,
    warn,
  );

  expect(collections.jobs).toMatchObject({
    sort: { by: "id" },
    label: "Jobs",
    description: "Open positions.",
  });
});

it("carries a localized collection's languages, which it needs", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const collections = { jobs: { localized: true } };`,
  });
  const paths = {
    content: join(root, "src/content.config.ts"),
    cms: join(root, "src/cms.config.ts"),
  };
  const i18n = { locales: ["en", "de"], defaultLocale: "en" };

  await expect(loadConfigs(root, paths, i18n, warn)).resolves.toMatchObject({
    collections: { jobs: { i18n } },
  });
  await expect(loadConfigs(root, paths, null, warn)).rejects.toThrow('"jobs" is localized');
});

it("rejects a field sort by no comparable top-level field", async () => {
  const root = project({
    // The throwaway project has no node_modules, so zod is imported from ours.
    "src/content.config.ts": `import { z } from "${import.meta.resolve("astro/zod")}";
export const collections = { jobs: { loader: { __cmsPattern: "**/*.yaml" }, schema: z.object({ tags: z.array(z.string()) }) } };`,
    "src/cms.config.ts": `export const collections = { jobs: { sort: { by: "field", field: "tags" } } };`,
  });

  await expect(
    loadConfigs(
      root,
      { content: join(root, "src/content.config.ts"), cms: join(root, "src/cms.config.ts") },
      null,
      warn,
    ),
  ).rejects.toThrow('cannot sort by "tags"');
});

it("rejects a component that points editors to an unknown collection", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const components = { Jobs: { collections: ["jobs", "projects"] } };`,
  });

  await expect(
    loadConfigs(
      root,
      {
        content: join(root, "src/content.config.ts"),
        cms: join(root, "src/cms.config.ts"),
      },
      null,
      warn,
    ),
  ).rejects.toThrow('Jobs lists "projects"');
});

it("resolves each component's file like the site's imports, and refuses a missing one", async () => {
  const config = (path: string) =>
    `export const components = { Steps: { component: "@/components/Steps.astro", children: { Step: { component: "${path}" } } } };`;
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "src/components/Steps.astro": "",
    "src/components/Step.astro": "",
  };
  const root = project({ ...files, "src/cms.config.ts": config("./components/Step.astro") });

  const { componentFiles } = await loadConfigs(
    root,
    { content: null, cms: join(root, "src/cms.config.ts") },
    null,
    warn,
  );

  expect(componentFiles).toEqual({
    Steps: join(root, "src/components/Steps.astro"),
    Step: join(root, "src/components/Step.astro"),
  });

  const broken = project({ ...files, "src/cms.config.ts": config("@/components/Missing.astro") });

  await expect(
    loadConfigs(broken, { content: null, cms: join(broken, "src/cms.config.ts") }, null, warn),
  ).rejects.toThrow('Step renders with "@/components/Missing.astro", which names no file');
});
