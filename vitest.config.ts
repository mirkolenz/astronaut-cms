import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const path = (...segments: string[]) => resolve(import.meta.dirname, ...segments);

// Standalone rather than the build config, so tests skip its plugins. The
// integration generates the virtual modules, so tests resolve them to fixtures.
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      { find: "astro:env/server", replacement: path("tests/fixtures/env.ts") },
      { find: /^astro:content$/, replacement: path("tests/fixtures/astro-content.ts") },
      ...["ui", "server", "server-features", "local-storage", "content"].map((name) => ({
        find: `virtual:astronaut-cms/${name}`,
        replacement: path("tests/fixtures", `${name}.ts`),
      })),
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // Busy builders take several times as long for the tests that run Git or a build.
    testTimeout: 15_000,
  },
});
