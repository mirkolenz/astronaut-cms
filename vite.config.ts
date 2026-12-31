import { globSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig, perEnvironmentPlugin } from "vite";
import { dts } from "rolldown-plugin-dts";
import pkg from "./package.json" with { type: "json" };
import { thirdPartyLicenses } from "./vite.licenses.ts";
import {
  deferPackages,
  dependencyPolicy,
  environmentAliases,
  isolateModules,
  shrinkImages,
} from "./vite.plugins.ts";
import { ADMIN_EXTERNALS } from "./src/integration/licenses.ts";

const src = (path: string) => resolve(import.meta.dirname, "src", path);

/** The admin's UI components, which sites build their pages with. */
const UI_DIR = "client/components/ui";

// The server compiles in no third-party code and may import only the declared
// dependencies. The admin shares React, Astro and Lucide with the site's build.
// Every declaration names only what a site can install. See the security guide.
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
      // The frontmatter splitting the content parser uses, without astro's Node-side Vite helpers.
      "astro/markdown": fileURLToPath(import.meta.resolve("@astrojs/internal-helpers/frontmatter")),
      // A slimmer stand-in for what Streamdown imports.
      "rehype-raw": src("client/bundle/disabled-plugin.ts"),
      // Every language and theme there is otherwise.
      "shiki/langs": src("client/bundle/shiki.ts"),
      "shiki/themes": src("client/bundle/shiki.ts"),
    }),
    tailwindcss(),
    // The logo, sized for the sign-in page on high-density screens.
    shrinkImages(256),
    // The licenses of the packages compiled in, which their terms require to travel with them.
    thirdPartyLicenses({
      fileName: "THIRD_PARTY_LICENSES.md",
      inlined: [
        // The stylesheets Tailwind inlines.
        "@fontsource-variable/geist",
        "@tailwindcss/typography",
        "tailwindcss",
        "tw-animate-css",
        // What the prebuilt browser build of jszip inlines, which the Word worker loads.
        "immediate",
        "lie",
        "pako",
        "setimmediate",
      ],
      fallbacks: {
        // A sibling from the same repository, with the copyright line.
        "@ai-sdk/provider-utils": { file: "node_modules/@ai-sdk/provider/LICENSE" },
      },
      vendored: {
        // The port of zlib that pako bundles, whose notice is not named like a license file.
        "pako (zlib port)": ["node_modules/pako/lib/zlib/README"],
        // The components copied from shadcn/ui and its ejected stylesheet.
        "shadcn/ui": ["src/client/components/ui/LICENSE.md"],
      },
    }),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: src("client/routes"),
      generatedRouteTree: src("client/routeTree.gen.ts"),
      semicolons: true,
      quoteStyle: "double",
    }),
    // The admin opens without waiting for the editor and its parsers.
    deferPackages("client", src("client/index.tsx"), ["lexical", "micromark", "acorn"]),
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
            "server-assistant": src("ai/handler.ts"),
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
            // Optional features, which a site's build links only where they are enabled.
            isolateModules([src("ai/handler.ts")]),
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
              // Exported by the package, so their names have to be stable.
              names.includes("styles.css") || names.includes("logo.png")
                ? "[name][extname]"
                : "assets/[name]-[hash][extname]",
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
            admin: src("client/admin.ts"),
            "admin-assistant": src("client/components/ai/assistant-page.tsx"),
            "admin-webmcp": src("client/lib/webmcp/index.ts"),
            // Helpers available to the public client module and custom pages.
            config: src("config.ts"),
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
            // Share Lucide with the icons selected by the site's config.
            // The declarations of the UI components name the packages
            // they wrap, optional peers a site installs for their types.
            dependencyPolicy({
              self: pkg.name,
              external: ADMIN_EXTERNALS,
              types: Object.keys(pkg.peerDependencies),
            }),
            isolateModules(["ai", "cli", "integration", "server"].map(src)),
            // Optional features, which a site's build links only where they are enabled.
            isolateModules(["client/components/ai", "client/lib/ai"].map(src)),
            isolateModules([src("client/lib/webmcp")]),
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
