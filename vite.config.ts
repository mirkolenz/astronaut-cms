import { globSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig, perEnvironmentPlugin } from "vite";
import { dts } from "rolldown-plugin-dts";
import pkg from "./package.json" with { type: "json" };
import { licenses } from "./vite.licenses.ts";
import { dependencyPolicy, environmentAliases } from "./vite.plugins.ts";

const src = (path: string) => resolve(import.meta.dirname, "src", path);

/** The admin's UI components, which sites build their pages with. */
const UI_DIR = "client/components/ui";

// The server compiles in no third-party code and may import only the declared
// dependencies. The admin is one bundle with everything compiled in but React,
// which the site's editors render inside it. Every declaration names only what
// a site can install. See the security guide.
export default defineConfig({
  base: "./",
  // The declarations the dts plugin emits are modules too, and not for stripping.
  oxc: { exclude: /\.(js|d\.ts)$/ },
  resolve: { tsconfigPaths: true },
  plugins: [
    environmentAliases("client", {
      // CommonJS `acorn-jsx` would otherwise pull in acorn's CommonJS build beside
      // the ES one micromark imports, the same parser twice.
      acorn: fileURLToPath(import.meta.resolve("acorn")),
      // Slimmer stand-ins for what the admin's dependencies import.
      "@codemirror/language-data": src("client/bundle/codemirror-languages.ts"),
      "rehype-raw": src("client/bundle/disabled-plugin.ts"),
    }),
    tailwindcss(),
    // The licenses of the packages compiled in, which their terms require to travel with them.
    licenses([
      // The stylesheet and its fonts.
      "@fontsource-variable/geist",
      "@mdxeditor/editor",
      "@tailwindcss/typography",
      "tailwindcss",
      "tw-animate-css",
      // The PDF worker, with the pdf.js build unpdf bundles,
      // its image decoders, color management and brotli decoder.
      {
        name: "unpdf",
        notices: [
          "LICENSE_PDFJS",
          "LICENSE_PDFJS_JBIG2",
          "LICENSE_PDFJS_OPENJPEG",
          "LICENSE_PDFJS_QCMS",
          "LICENSE_JBIG2",
          "LICENSE_OPENJPEG",
          "LICENSE_QCMS",
          "LICENSE_BROTLI",
        ].map((file) => `dist/licenses/${file}`),
      },
      // The Word worker, mammoth and the dependencies its browser build bundles,
      // among them those of jszip's dist: pako, lie, immediate and setimmediate.
      "@xmldom/xmldom",
      "base64-js",
      "dingbat-to-unicode",
      "immediate",
      "jszip",
      "lie",
      "lop",
      "mammoth",
      "option",
      "pako",
      "setimmediate",
      "underscore",
      "xmlbuilder",
    ]),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: src("client/routes"),
      generatedRouteTree: src("client/routeTree.gen.ts"),
      semicolons: true,
      quoteStyle: "double",
    }),
    // One declaration file beside each library entry. Not in `rolldownOptions.plugins`,
    // which the worker builds share, and whose `buildStart` would reset the plugin's state.
    {
      ...perEnvironmentPlugin("dts", ({ config }) => !!config.build.lib && dts()),
      apply: "build",
    },
  ],
  // Self-contained, since each is loaded on its own from a blob (see `extractInWorker`).
  worker: {
    format: "es",
    rolldownOptions: { output: { codeSplitting: false } },
  },
  // The environments share nothing, so they build side by side.
  builder: {
    buildApp: async (builder) => {
      await Promise.all(Object.values(builder.environments).map((env) => builder.build(env)));
    },
  },
  environments: {
    server: {
      consumer: "server",
      // Vite externalizes nothing itself, so `dependencyPolicy` alone decides.
      resolve: { noExternal: true },
      build: {
        outDir: "dist/server",
        // The site's own build lowers it for its runtime.
        target: "esnext",
        lib: {
          entry: {
            integration: src("integration/index.ts"),
            config: src("config.ts"),
            images: src("site/images.ts"),
            files: src("site/files.ts"),
            content: src("site/content.ts"),
            internal: src("internal/index.ts"),
            endpoint: src("server/endpoint.ts"),
            "server-local": src("server/storage/local.ts"),
            cli: src("cli/index.ts"),
          },
          formats: ["es"],
        },
        rolldownOptions: {
          plugins: [
            dependencyPolicy({
              self: pkg.name,
              external: Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }),
              strict: true,
            }),
          ],
          // Node's builtins have no import side effects, so a helper import that tree
          // shaking empties leaves no bare `import "node:module"` the admin bundle reaches.
          treeshake: {
            moduleSideEffects: [{ test: /^node:/, external: true, sideEffects: false }],
          },
          output: { chunkFileNames: "chunks/[name]-[hash].js" },
        },
      },
    },
    // An app build rather than a library one, which would inline every font.
    styles: {
      consumer: "client",
      build: {
        outDir: "dist/styles",
        copyPublicDir: false,
        rolldownOptions: {
          input: { styles: src("astro/styles.css") },
          output: {
            assetFileNames: ({ names }) =>
              names.includes("styles.css") ? "[name][extname]" : "assets/[name]-[hash][extname]",
          },
        },
      },
    },
    // Named `client`, the environment Vite always builds. A library build, since the
    // site bundles it again, which leaves preloading its chunks to the site's build.
    client: {
      build: {
        outDir: "dist/admin",
        copyPublicDir: false,
        lib: {
          entry: {
            bootstrap: src("client/bootstrap.ts"),
            editor: src("client/editor.ts"),
            admin: src("client/admin.ts"),
            // What the admin loads of `cms.config`, as `astronaut-cms/config` and
            // `astronaut-cms/internal` resolve under the admin's export condition,
            // so it shares the admin's chunks instead of the server's unbundled ones.
            config: src("config.ts"),
            internal: src("internal/user-config.ts"),
            // Every UI component, each its own entry, as `astronaut-cms/ui/*` exports them.
            ...Object.fromEntries(
              globSync("*.tsx", { cwd: src(UI_DIR) }).map((file) => [
                `ui/${basename(file, ".tsx")}`,
                src(`${UI_DIR}/${file}`),
              ]),
            ),
          },
          formats: ["es"],
        },
        rolldownOptions: {
          // React's `"use client"` only matters to server components, which the admin has none of.
          checks: { moduleLevelDirective: false },
          // Worker builds take these too.
          plugins: [
            // React and astro's zod are the site's, one instance for the admin and its
            // `cms.config`. The editor's declarations use the mdast types
            // the server's already depend on, those of the MDX elements from a
            // dependency of this package. The declarations of the UI components
            // name the packages they wrap, optional peers a site installs for their types.
            dependencyPolicy({
              self: pkg.name,
              external: ["astro", "react", "react-dom", "@types/mdast"],
              types: ["mdast-util-mdx", ...Object.keys(pkg.peerDependencies)],
            }),
          ],
          output: {
            // Vite keeps a library's whitespace, which a bundle nobody reads only pays for.
            minify: true,
            chunkFileNames: "assets/[name]-[hash].js",
          },
        },
      },
    },
  },
});
