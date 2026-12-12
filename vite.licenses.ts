import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";
import { LICENSES_FILE, packageLicense, type License } from "./src/integration/licenses.ts";

/** A package by name, or with the notice files, relative to it, of the code it bundles in turn. */
export type LicensedPackage = string | { name: string; notices: string[] };

async function licenseOf(pkg: LicensedPackage): Promise<License> {
  const { name, notices = [] } = typeof pkg === "string" ? { name: pkg } : pkg;
  const manifest = findPackageJSON(name, import.meta.url);

  if (!manifest) throw new Error(`Cannot find the package.json of ${name}.`);

  const dir = dirname(manifest);
  const license = await packageLicense(dir);
  const texts = await Promise.all(notices.map((file) => readFile(join(dir, file), "utf8")));

  return { ...license, text: [license.text, ...texts].filter(Boolean).join("\n\n") };
}

/**
 * Writes the licenses `build.license` finds for the admin together with those of `packages`,
 * which it misses since only the admin's workers or the stylesheet import them.
 * A site's build serves them with those of what it bundles into the admin, see `licensesPlugin`.
 */
export function licenses(packages: LicensedPackage[]): Plugin {
  return {
    name: "licenses",
    config: () => ({
      environments: { client: { build: { license: { fileName: LICENSES_FILE } } } },
    }),
    generateBundle: {
      // After Vite has emitted its JSON.
      order: "post",
      async handler(_, bundle) {
        const asset = bundle[LICENSES_FILE];

        if (asset?.type !== "asset" || typeof asset.source !== "string") return;

        const extra = await Promise.all(packages.map(licenseOf));
        const found = JSON.parse(asset.source) as License[];
        const all = [...found, ...extra];
        const missing = all.filter(({ text }) => !text).map(({ name }) => name);

        if (missing.length > 0) {
          this.warn(`No license text found for ${missing.join(", ")}: their packages ship none.`);
        }

        asset.source = JSON.stringify(all);
      },
    },
  };
}
