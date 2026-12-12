import { existsSync } from "node:fs";
import { join } from "pathe";

const CONFIG_EXTENSIONS = ["ts", "tsx", "mts", "js", "jsx", "mjs"];

/** The config file `base` names in `rootDir`, whichever extension it has, or null. */
export function findConfig(rootDir: string, base: string): string | null {
  for (const ext of CONFIG_EXTENSIONS) {
    const candidate = join(rootDir, `${base}.${ext}`);

    if (existsSync(candidate)) return candidate;
  }

  return null;
}
