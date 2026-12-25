import { fileURLToPath } from "node:url";
import { join } from "pathe";
import { build, resolveConfig } from "vite";
import { expect, it } from "vitest";
import {
  resolveClientConfig,
  resolvePlatform,
  resolveServerConfig,
} from "@/integration/resolve-config";
import { cmsVitePlugin, type CmsVitePluginOptions } from "@/integration/vite-plugin";
import { cmsConfigSchema, type CmsConfig } from "@/integration/config-schema";
import type { CollectionManifest } from "@/shared/types";
import { project } from "@tests/fixtures/project";

const plugin = (
  root: string,
  userConfigPath: string | null = null,
  {
    referenced = null,
    config = {},
    collections = {},
  }: Partial<Pick<CmsVitePluginOptions, "referenced">> & {
    config?: CmsConfig;
    collections?: CollectionManifest;
  } = {},
) =>
  cmsVitePlugin({
    clientConfig: resolveClientConfig(
      cmsConfigSchema.parse(config),
      {},
      false,
      collections,
      resolvePlatform({}),
    ),
    serverConfig: resolveServerConfig(
      cmsConfigSchema.parse({}),
      root,
      { base: "/", trailingSlash: "ignore", site: undefined },
      false,
    ),
    userConfigPath,
    components: {},
    componentsEntry: join(root, "components.ts"),
    collectionsEntry: join(root, "collections.js"),
    pages: {},
    rootDir: root,
    referenced,
  });

it("loads a CMS config that exports collections without components", async () => {
  const root = project({
    "src/cms.config.ts": "export const collections = {};",
    "src/entry.ts":
      'import { components } from "virtual:astronaut-cms/user-config"; export default components;',
  });
  const result = await build({
    root,
    logLevel: "silent",
    resolve: {
      alias: {
        "astronaut-cms/internal": join(import.meta.dirname, "../src/internal/user-config.ts"),
      },
    },
    plugins: [plugin(root, join(root, "src/cms.config.ts"))],
    build: { lib: { entry: "src/entry.ts", formats: ["es"] }, write: false },
  });

  expect(result).toBeDefined();
});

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

  await expect(
    build({
      root,
      logLevel: "silent",
      plugins: [plugin(root)],
      build: { lib: { entry: "src/entry.ts", formats: ["es"] }, write: false },
    }),
  ).rejects.toThrow(/resolve/i);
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
    plugins: [plugin(root, null, { collections: { team } })],
    build: { lib: { entry: "src/entry.ts", formats: ["es"] }, write: false },
  });
  const [output] = [result].flat();
  const code =
    output && "output" in output
      ? output.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join()
      : "";

  expect(code).toMatch(/team:\s*\[\]/);
});

/** The files Vite emits when the site uses a single resolver. */
async function assetMaps(root: string, options: Parameters<typeof plugin>[2]) {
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
    plugins: [plugin(root, null, options)],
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
