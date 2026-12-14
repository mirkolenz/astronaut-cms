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
import { project } from "@tests/fixtures/project";

const plugin = (
  root: string,
  userConfigPath: string | null = null,
  {
    referenced = null,
    config = {},
  }: Partial<Pick<CmsVitePluginOptions, "referenced">> & {
    config?: CmsConfig;
  } = {},
) =>
  cmsVitePlugin({
    clientConfig: resolveClientConfig(
      cmsConfigSchema.parse(config),
      {},
      false,
      {},
      resolvePlatform({}),
    ),
    serverConfig: resolveServerConfig(cmsConfigSchema.parse({}), root, null, "/", "ignore", false),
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

it("stands in for the admin's editor primitives on the server", async () => {
  const root = project({
    "src/entry.ts": 'export { NestedLexicalEditor } from "astronaut-cms/editor";',
  });
  const result = await build({
    root,
    logLevel: "silent",
    resolve: {
      alias: {
        "astronaut-cms/internal": join(import.meta.dirname, "../src/internal/editor-stubs.ts"),
      },
    },
    plugins: [plugin(root)],
    build: { ssr: "src/entry.ts", write: false },
  });

  expect(JSON.stringify(result)).toContain("only runs in the admin");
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
  const root = project({
    "src/entry.ts": 'export { resolveFile } from "astronaut-cms/files";',
    "src/assets/photo.jpg": "jpeg",
    "src/assets/doc.pdf": "pdf",
  });
  const outputs = await assetMaps(root, {
    referenced: [
      { kind: "image", location: { library: "repo", path: "photo.jpg" } },
      { kind: "file", location: { library: "repo", path: "doc.pdf" } },
    ],
  });

  expect(outputs).toContainEqual(expect.stringMatching(/^assets\/doc-/));
  expect(outputs).not.toContainEqual(expect.stringMatching(/^assets\/photo-/));
});
