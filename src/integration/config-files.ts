import { existsSync } from "node:fs";
import { join } from "pathe";

// Astro looks up the site config and source modules in different orders.
const SOURCE_EXTENSIONS = ["mjs", "js", "mts", "ts"];
const CONFIG_EXTENSIONS = {
  "astro.config": ["mjs", "js", "ts", "mts"],
  "content.config": SOURCE_EXTENSIONS,
  "live.config": SOURCE_EXTENSIONS,
  "cms.config": ["ts", "tsx", "mts", "js", "jsx", "mjs"],
};

/** The config file `base` names in `rootDir`, whichever extension it has, or null. */
export function findConfig(rootDir: string, base: keyof typeof CONFIG_EXTENSIONS): string | null {
  for (const ext of CONFIG_EXTENSIONS[base]) {
    const candidate = join(rootDir, `${base}.${ext}`);

    if (existsSync(candidate)) return candidate;
  }

  return null;
}
