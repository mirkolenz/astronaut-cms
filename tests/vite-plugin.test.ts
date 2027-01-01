import { fileURLToPath } from "node:url";
import { join } from "pathe";
import { build, resolveConfig } from "vite";
import { expect, it } from "vitest";
import { resolveClientConfig, resolveServerConfig } from "@/integration/resolve-config";
import { cmsVitePlugin, type CmsVitePluginOptions } from "@/integration/vite-plugin";
import { loadConfigs } from "@/integration/load-config";
import { cmsConfigSchema, type CmsConfig } from "@/integration/config-schema";
import type { CollectionManifest } from "@/shared/types";
import { project } from "@tests/fixtures/project";
import { siteManifest } from "@tests/fixtures/collections";

type Options = Partial<
  Pick<CmsVitePluginOptions, "features" | "referenced" | "ui" | "handlers" | "configPath">
> & {
  config?: CmsConfig;
  collections?: CollectionManifest;
};

const plugin = (
  root: string,
  {
    features = { assistant: false, webmcp: false },
    referenced = null,
    ui,
    handlers = {},
    configPath = null,
    config = {},
    collections = {},
  }: Options = {},
) =>
  cmsVitePlugin({
    clientConfig: resolveClientConfig(
      cmsConfigSchema.parse(config),
      {},
      false,
      siteManifest(collections),
    ),
    serverConfig: resolveServerConfig(
      cmsConfigSchema.parse({ adminOrigin: "https://admin.example" }),
      root,
      { base: "/", site: "https://site.test" },
      false,
    ),
    features,
    ui: ui ?? { clientPath: null, lucide: [], pages: {} },
    siteMediaPath: null,
    componentsEntry: join(root, "components.ts"),
    collectionsEntry: join(root, "collections.js"),
    handlers,
    configPath,
    rootDir: root,
    referenced,
    thumbnails: new Map(),
  });

function emittedCode(result: Awaited<ReturnType<typeof build>>) {
  return [result]
    .flat()
    .flatMap((output) =>
      "output" in output ? output.output.map((chunk) => ("code" in chunk ? chunk.code : "")) : [],
    )
    .join("\n");
}

const browserBuild = (root: string, options?: Options) =>
  build({
    root,
    logLevel: "silent",
    plugins: [plugin(root, options)],
    build: { lib: { entry: "src/entry.ts", formats: ["es"] }, write: false },
  });

it("keeps private settings and unused Lucide icons out of every public chunk", async () => {
  const root = project({
    "src/cms.client.ts": 'export const hooks = { uploadPath: () => "public-hook" };',
    "src/page.ts": 'export default "public-page";',
    "src/entry.ts": 'export { icons, hooks, pages } from "virtual:astronaut-cms/ui";',
  });
  const result = await browserBuild(root, {
    config: { contact: "private-contact" },
    ui: {
      clientPath: join(root, "src/cms.client.ts"),
      lucide: ["House"],
      pages: { page: join(root, "src/page.ts") },
    },
  });
  const code = emittedCode(result);

  expect(code).toContain("public-hook");
  expect(code).toContain("public-page");
  expect(code).toContain('"house"');
  expect(code).not.toContain('"alarm-clock"');
  expect(code).not.toContain("private-contact");
});

it("bundles an icons-only registry without requiring hooks or importing the overridden icon", async () => {
  const root = project({
    "src/cms.config.ts": `export const sidebar = { home: { label: "Home", href: "/", icon: "House" } };`,
    "src/cms.client.ts": `export const icons = {
      House: () => "custom-house",
      Winery: () => "custom-winery",
    };`,
    "src/entry.ts": 'export { icons, hooks } from "virtual:astronaut-cms/ui";',
  });
  const { ui, siteMediaPath } = await loadConfigs(
    root,
    { cms: join(root, "src/cms.config.ts"), content: null },
    null,
    () => {},
  );
  const code = emittedCode(await browserBuild(root, { ui }));

  expect(siteMediaPath).toBeNull();
  expect(code).toContain("custom-house");
  expect(code).toContain("custom-winery");
  expect(code).not.toContain('"house"');
});

it.each([
  "virtual:astronaut-cms/server",
  "virtual:astronaut-cms/server-features",
  "virtual:astronaut-cms/content",
  "virtual:astronaut-cms/local-storage",
])("refuses indirect browser imports of %s", async (source) => {
  const root = project({
    "src/entry.ts": 'export const page = () => import("./shared");',
    "src/shared.ts": `export * from "${source}";`,
  });

  await expect(browserBuild(root)).rejects.toThrow(/Server-only CMS/);
});

it.each(["assistant", "webmcp"] as const)("links only the %s a site enables", async (name) => {
  const root = project({
    "src/admin.ts": 'export * from "virtual:astronaut-cms/admin-features";',
    "src/server.ts": 'export * from "virtual:astronaut-cms/server-features";',
  });
  const features = { assistant: false, webmcp: false, [name]: true };
  const linked = await Promise.all(
    [{ lib: { entry: "src/admin.ts", formats: ["es" as const] } }, { ssr: "src/server.ts" }].map(
      async (target) =>
        emittedCode(
          await build({
            root,
            logLevel: "silent",
            plugins: [plugin(root, { features })],
            build: { ...target, write: false, rolldownOptions: { external: /^astronaut-cms\// } },
          }),
        ).matchAll(/"(astronaut-cms\/[\w-]+)"/g),
    ),
  );

  expect(linked.flatMap((matches) => [...matches].map(([, entry]) => entry))).toEqual(
    {
      assistant: ["astronaut-cms/admin-assistant", "astronaut-cms/server-assistant"],
      webmcp: ["astronaut-cms/admin-webmcp"],
    }[name],
  );
});

it.each(["./cms.config", "./cms.config.ts?raw", "./handler"])(
  "refuses to publish %s with a custom page",
  async (source) => {
    const root = project({
      "src/entry.ts": `export * from "${source}";`,
      "src/cms.config.ts": "export const collections = {};",
      "src/handler.ts": 'export const key = "private-handler";',
    });

    await expect(
      browserBuild(root, {
        configPath: join(root, "src/cms.config.ts"),
        handlers: { reports: join(root, "src/handler.ts") },
      }),
    ).rejects.toThrow(/Server-only CMS/);
  },
);

it("allows linked admin styles and fonts in dev without the local storage plugin", async () => {
  const root = project({});
  const config = await resolveConfig({ root, plugins: [plugin(root)] }, "serve");
  const styles = new URL(".", import.meta.resolve("astronaut-cms/styles.css"));

  expect(config.server.fs.allow).toContain(fileURLToPath(styles));
});

it("pre-bundles the package only where a server environment discovers dependencies", async () => {
  const root = project({});
  const { environments } = await resolveConfig(
    {
      root,
      logLevel: "silent",
      plugins: [plugin(root)],
      environments: { ssr: {}, worker: { optimizeDeps: { noDiscovery: false } } },
    },
    "serve",
  );

  expect(environments.ssr?.optimizeDeps.include).not.toContain("astronaut-cms/endpoint");
  expect(environments.worker?.optimizeDeps.include).toContain("astronaut-cms/endpoint");
});

it("leaves an import named like an object property to other plugins", async () => {
  const root = project({ "src/entry.ts": 'export { default } from "toString";' });

  await expect(browserBuild(root)).rejects.toThrow(/resolve/i);
});

it("serves an empty file order while a file collection's file does not parse", async () => {
  const root = project({
    "src/team.toml": "a = [",
    "src/entry.ts": 'export { fileOrder } from "virtual:astronaut-cms/content";',
  });
  const team: CollectionManifest[string] = {
    name: "team",
    type: "data",
    schema: null,
    loaderType: "file",
    loaderPattern: null,
    loaderBase: null,
    loaderFileName: "src/team.toml",
    sort: { by: "file" },
    i18n: null,
    fixedEntries: null,
  };
  const result = await build({
    root,
    logLevel: "silent",
    plugins: [plugin(root, { collections: { team } })],
    build: { ssr: "src/entry.ts", write: false },
  });

  expect(emittedCode(result)).toMatch(/"?team"?:\s*\[\]/);
});

/** The files Vite emits when the site uses a single resolver. */
async function assetMaps(root: string, options: Options) {
  const result = await build({
    root,
    logLevel: "silent",
    resolve: {
      alias: {
        "@": join(import.meta.dirname, "../src"),
        "astronaut-cms/images": join(import.meta.dirname, "../src/site/images.ts"),
        "astronaut-cms/files": join(import.meta.dirname, "../src/site/files.ts"),
      },
    },
    plugins: [plugin(root, options)],
    build: { rolldownOptions: { input: "src/entry.ts" }, assetsInlineLimit: 0, write: false },
  });
  const [output] = [result].flat();

  return output && "output" in output ? output.output.map((chunk) => chunk.fileName) : [];
}

it("globs every library file in dev, whatever the case of its extension or its directory's name", async () => {
  const root = project({
    "src/entry.ts": 'export { resolveImage } from "astronaut-cms/images";',
    "src/assets (new)/IMG_1.JPG": "jpeg",
  });

  const config = { media: { repo: { directory: "src/assets (new)" } } };

  expect(await assetMaps(root, { config })).toContainEqual(
    expect.stringMatching(/^assets\/IMG_1-.*\.JPG$/),
  );
});

it("bundles only the library files content references in a build", async () => {
  const root = project({
    "src/entry.ts": 'export { resolveImage } from "astronaut-cms/images";',
    "src/assets/used.png": "png",
    "src/assets/unused.png": "png",
    "src/assets/doc.pdf": "pdf",
  });
  const outputs = await assetMaps(root, {
    referenced: [
      { kind: "image", location: { library: "repo", path: "used.png" } },
      { kind: "file", location: { library: "repo", path: "doc.pdf" } },
    ],
  });

  expect(outputs).toContainEqual(expect.stringMatching(/^assets\/used-/));
  expect(outputs).not.toContainEqual(expect.stringMatching(/^assets\/doc-/));
  expect(outputs).not.toContainEqual(expect.stringMatching(/unused/));
});

it("keeps image imports out of a build that only resolves files", async () => {
  const file = "Jose\u0301.pdf";
  const root = project({
    "src/entry.ts": 'export { resolveFile } from "astronaut-cms/files";',
    "src/assets/photo.jpg": "jpeg",
    [`src/assets/${file}`]: "pdf",
  });
  const outputs = await assetMaps(root, {
    referenced: [
      { kind: "image", location: { library: "repo", path: "photo.jpg" } },
      { kind: "file", location: { library: "repo", path: file } },
    ],
  });

  expect(outputs).toContainEqual(expect.stringMatching(/^assets\/Jos.*\.pdf$/));
  expect(outputs).not.toContainEqual(expect.stringMatching(/^assets\/photo-/));
});
