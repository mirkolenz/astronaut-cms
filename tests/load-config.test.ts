import { symlinkSync } from "node:fs";
import { join } from "pathe";
import { expect, it } from "vitest";
import { findConfig } from "@/integration/config-files";
import { loadConfigs } from "@/integration/load-config";
import { CMS_LOCALIZED } from "@/shared/field-schema";
import { entryTitle } from "@/shared/types";
import { project } from "@tests/fixtures/project";

const warn = () => {};

/** The config files of `root`, each null when left out. */
const paths = (root: string, { content = true, cms = true } = {}) => ({
  content: content ? join(root, "src/content.config.ts") : null,
  cms: cms ? join(root, "src/cms.config.ts") : null,
});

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
    const { collections } = await loadConfigs(root, paths(root, { cms: false }), null, warn);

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

  await expect(loadConfigs(root, paths(root), null, warn)).rejects.toThrow(
    '"records" cannot sort by file',
  );
});

it("leaves out a collection whose loader the CMS cannot mirror, and says so", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = {
  jobs: { loader: { __cmsPattern: "**/*.md" } },
  docs: { loader: { name: "docs", load: async () => {} } },
};`,
  });
  const warnings: string[] = [];
  const { collections } = await loadConfigs(root, paths(root, { cms: false }), null, (message) =>
    warnings.push(message),
  );

  expect(Object.keys(collections)).toEqual(["jobs"]);
  expect(warnings).toEqual([expect.stringContaining('"docs"')]);
});

it("carries a collection's label and description into the manifest", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const collections = { jobs: { label: "Jobs", description: "Open positions." } };`,
  });

  const { collections } = await loadConfigs(root, paths(root), null, warn);

  expect(collections.jobs).toMatchObject({
    sort: { by: "id" },
    label: "Jobs",
    description: "Open positions.",
  });
});

it("collects each Lucide icon once across collections, nested components and sidebar items", async () => {
  const root = project({
    "src/content.config.ts":
      'export const collections = { jobs: { loader: { __cmsPattern: "*.md" } } };',
    "src/cms.config.ts": `export const collections = { jobs: { icon: "House" } };
export const components = {
  Grid: { component: "./Grid.astro", icon: "House", children: {
    Tile: { component: "./Tile.astro", icon: "Image" },
  } },
};
export const sidebar = {
  docs: { label: "Docs", href: "/docs", icon: "Book" },
  reports: { label: "Reports", component: "./reports", handler: "./handler" },
};`,
    "src/Grid.astro": "",
    "src/Tile.astro": "",
    "src/reports.ts": "export default () => null;",
    "src/handler.ts": "export default () => null;",
  });
  const result = await loadConfigs(root, paths(root), null, warn);

  expect(result.ui).toEqual({
    clientPath: null,
    lucide: ["House", "Image", "Book"],
    pages: { reports: join(root, "src/reports.ts") },
  });
  expect(result.handlers).toEqual({ reports: join(root, "src/handler.ts") });
  expect(result.sidebar).toEqual([
    { key: "docs", label: "Docs", icon: "Book", kind: "link", href: "/docs" },
    { key: "reports", label: "Reports", kind: "page" },
  ]);
});

it("loads React icons with Astro's preserved JSX and skips overridden Lucide imports", async () => {
  const root = project({
    "tsconfig.json": '{"compilerOptions":{"jsx":"preserve"}}',
    "src/cms.client.tsx": `export const icons = { Winery: () => <svg />, House: () => <svg /> };
export const hooks = { isSiteMedia: () => true };`,
    "src/cms.config.ts": `export const sidebar = {
  wines: { label: "Wine", href: "/", icon: "Winery" },
  home: { label: "Home", href: "/", icon: "House" },
  docs: { label: "Docs", href: "/", icon: "Book" },
};`,
  });
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "dir");
  const result = await loadConfigs(root, paths(root, { content: false }), null, warn);

  expect(result.ui.lucide).toEqual(["Book"]);
  expect(result.siteMediaPath).toBe(join(root, "src/cms.client.tsx"));
  expect(result.sidebar.map(({ icon }) => icon)).toEqual(["Winery", "House", "Book"]);
});

it("rejects names missing from the site registry and Lucide before generating imports", async () => {
  const root = project({
    "src/cms.client.ts": "export const icons = { Winery: () => null };",
    "src/cms.config.ts": `export const sidebar = { docs: { label: "Docs", href: "/", icon: "Boook" } };`,
  });

  await expect(loadConfigs(root, paths(root, { content: false }), null, warn)).rejects.toThrow(
    'unknown icon "Boook"',
  );
});

it("names the sidebar link the admin could not resolve", async () => {
  const root = project({
    "src/cms.config.ts": `export const sidebar = { shop: { label: "Shop", href: "https://shop.test:99999" } };`,
  });

  await expect(loadConfigs(root, paths(root, { content: false }), null, warn)).rejects.toThrow(
    'the href of "shop"',
  );
});

it("carries a localized collection's languages, which it needs", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const collections = { jobs: { localized: true } };`,
  });
  const i18n = { locales: ["en", "de"], defaultLocale: "en" };

  await expect(loadConfigs(root, paths(root), i18n, warn)).resolves.toMatchObject({
    collections: { jobs: { i18n } },
  });
  await expect(loadConfigs(root, paths(root), null, warn)).rejects.toThrow('"jobs" is localized');
  await expect(
    loadConfigs(root, paths(root), { locales: ["en-US"], defaultLocale: "en-US" }, warn),
  ).rejects.toThrow("lowercase locale paths");
});

it("rejects a field sort by no comparable top-level field", async () => {
  const root = project({
    // The throwaway project has no node_modules, so zod is imported from ours.
    "src/content.config.ts": `import { z } from "${import.meta.resolve("astro/zod")}";
export const collections = { jobs: { loader: { __cmsPattern: "**/*.yaml" }, schema: z.object({ tags: z.array(z.string()) }) } };`,
    "src/cms.config.ts": `export const collections = { jobs: { sort: { by: "field", field: "tags" } } };`,
  });

  await expect(loadConfigs(root, paths(root), null, warn)).rejects.toThrow('cannot sort by "tags"');
});

it("rejects a component that points editors to an unknown collection", async () => {
  const root = project({
    "src/content.config.ts": `export const collections = { jobs: { loader: { __cmsPattern: "**/*.md" } } };`,
    "src/cms.config.ts": `export const components = { Jobs: { collections: ["jobs", "projects"] } };`,
  });

  await expect(loadConfigs(root, paths(root), null, warn)).rejects.toThrow('Jobs lists "projects"');
});

/** Loads a `jobs` collection of `pattern` with `schema` and the CMS `options`, zod imported from ours. */
const loadJobs = (pattern: string, schema: string, options: string) => {
  const root = project({
    "src/content.config.ts": `import { z } from "${import.meta.resolve("astro/zod")}";
export const collections = { jobs: { loader: { __cmsPattern: "${pattern}" }, schema: ${schema} } };`,
    "src/cms.config.ts": `export const collections = { jobs: ${options} };`,
  });

  return loadConfigs(root, paths(root), { locales: ["en", "de"], defaultLocale: "de" }, warn);
};

it("titles entries by a localized field in the default language", async () => {
  const { collections } = await loadJobs(
    "*.yaml",
    `z.object({ name: z.record(z.string(), z.string()).meta({ "${CMS_LOCALIZED}": true }) })`,
    '{ titleField: "name" }',
  );

  expect(entryTitle({ name: { en: "Red", de: "Rot" } }, collections.jobs)).toBe("Rot");
});

it("rejects a title field that is no string and one on a single entry", async () => {
  await expect(
    loadJobs("*.yaml", "z.object({ tags: z.array(z.string()) })", '{ titleField: "tags" }'),
  ).rejects.toThrow('cannot take its titles from "tags"');
  await expect(
    loadJobs("home.yaml", "z.object({ title: z.string() })", '{ titleField: "title" }'),
  ).rejects.toThrow('"jobs" has a single entry');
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

  const { componentFiles } = await loadConfigs(root, paths(root, { content: false }), null, warn);

  expect(componentFiles).toEqual({
    Steps: join(root, "src/components/Steps.astro"),
    Step: join(root, "src/components/Step.astro"),
  });

  const broken = project({ ...files, "src/cms.config.ts": config("@/components/Missing.astro") });

  await expect(loadConfigs(broken, paths(broken, { content: false }), null, warn)).rejects.toThrow(
    'Step renders with "@/components/Missing.astro", which names no file',
  );
});
