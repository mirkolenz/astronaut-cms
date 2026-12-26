import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "astro/zod";
import spdxLicenses from "spdx-license-list/full.js";

/** The license of a package, a file at its root such as `LICENSE`, `LICENCE.md` or `COPYING`. */
const LICENSE_FILE = /^(licen[cs]e|copying|notice)/i;

/**
 * The notices of the code a package bundles in turn, anywhere in it, such as `THIRD-PARTY-LICENSES.md.gz`,
 * `licenses/LICENSE_PDFJS`, the license of a vendored directory, or what minifiers extract into `*.LICENSE.txt`.
 */
const BUNDLED_NOTICE =
  /^(third-party-)?(licen[cs]es?|copying|notice)([-_][^./]*)?(\.(md|txt))?(\.gz)?$|\.licen[cs]e\.txt$/i;

const MODULES = "node_modules";

/** The license of a package that ships no license file: the license file of another package, or the text of an SPDX license. */
type Fallback = { file: string } | { spdx: string };

export interface LicenseOptions {
  /** The licenses of packages that ship no license file, by package name, files relative to the root. */
  fallbacks?: Record<string, Fallback>;
  /** The license files of code npm does not install, such as code copied into the repository, by its name, relative to the root. */
  vendored?: Record<string, string[]>;
}

/** An entry of `packages` in package-lock.json. */
const lockedPackage = z.object({
  version: z.string().optional(),
  license: z.string().optional(),
  dev: z.boolean().optional(),
  devOptional: z.boolean().optional(),
  link: z.boolean().optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});

/** A package or vendored code with the texts of its notices. */
interface Section {
  title: string;
  texts: string[];
}

const read = (file: string): string =>
  file.endsWith(".gz")
    ? gunzipSync(readFileSync(file)).toString("utf8")
    : readFileSync(file, "utf8");

/** The license files of the package in `dir` and the notices it bundles, leaving out the packages nested in it. */
function licenseFiles(dir: string): { own: string[]; bundled: string[] } {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && !relative(dir, entry.parentPath).split(sep).includes(MODULES),
  );
  const own = files.filter((entry) => entry.parentPath === dir && LICENSE_FILE.test(entry.name));
  const paths = (entries: typeof files) =>
    entries.map((entry) => join(entry.parentPath, entry.name)).toSorted();

  return {
    own: paths(own),
    bundled: paths(
      files.filter((entry) => !own.includes(entry) && BUNDLED_NOTICE.test(entry.name)),
    ),
  };
}

function spdxText(identifier: string): string {
  const license = spdxLicenses[identifier];

  if (!license) throw new Error(`${identifier} is no SPDX license identifier.`);

  return license.licenseText;
}

/**
 * The third-party notices of the npm project in `root`, from its package-lock.json,
 * each package with its license files or else its fallback, as Markdown.
 */
export function licenses(root: string, { fallbacks = {}, vendored = {} }: LicenseOptions = {}) {
  const { packages } = z
    .object({ packages: z.record(z.string(), lockedPackage) })
    .parse(JSON.parse(read(join(root, "package-lock.json"))));
  // The installed packages by their directory, which is their key in the lockfile.
  const installed = new Map(
    Object.entries(packages).filter(
      ([dir, { link }]) => dir.split("/").includes(MODULES) && !link && existsSync(join(root, dir)),
    ),
  );
  // The native builds of a package, which share its license.
  const parents = new Map(
    Object.entries(packages).flatMap(([dir, { optionalDependencies = {} }]) =>
      Object.keys(optionalDependencies).map((name) => [name, dir] as const),
    ),
  );
  const nameOf = (dir: string): string =>
    dir.slice(dir.lastIndexOf(`${MODULES}/`) + MODULES.length + 1);
  const fallbackText = (fallback: Fallback): string =>
    "file" in fallback ? read(join(root, fallback.file)) : spdxText(fallback.spdx);

  /** The package in `dir` with its license texts, empty if it ships none, and the notices it bundles. */
  const section = (dir: string): Section & { bundled: string[] } => {
    const entry = installed.get(dir);

    if (!entry) throw new Error(`${dir} is not installed.`);
    if (!entry.version) throw new Error(`Missing package version for ${dir}.`);

    const name = nameOf(dir);
    const parent = parents.get(name);
    const fallback = fallbacks[name];
    const { own, bundled } = licenseFiles(join(root, dir));
    const files = own.length > 0 || !parent ? own : licenseFiles(join(root, parent)).own;
    const texts = files.length > 0 ? files.map(read) : fallback ? [fallbackText(fallback)] : [];

    return {
      title: `${name} ${entry.version}${entry.license ? ` (${entry.license})` : ""}`,
      texts,
      bundled: bundled.map(read),
    };
  };

  /** The notices of the packages in `dirs` and of the vendored code. */
  const render = (dirs: Iterable<string>): string => {
    const found = [...new Set(dirs)].map(section);
    const missing = found.filter(({ texts }) => texts.length === 0).map(({ title }) => title);

    if (missing.length > 0) {
      throw new Error(`No license file ships with ${missing.join(", ")}, give them fallbacks.`);
    }

    const sections: Section[] = [
      ...found.map(({ title, texts, bundled }) => ({ title, texts: [...texts, ...bundled] })),
      ...Object.entries(vendored).map(([title, files]) => ({
        title,
        texts: files.map((file) => read(join(root, file))),
      })),
    ];
    // A set, since npm installs a version again where it cannot hoist it.
    const texts = new Set(
      sections.map(({ title, texts }) =>
        [`## ${title}`, ...texts.map((text) => text.trim())].join("\n\n"),
      ),
    );

    return `${["# Licenses", ...[...texts].toSorted((a, b) => a.localeCompare(b))].join("\n\n")}\n`;
  };

  return {
    render,

    /** Every package npm installs without dev dependencies, which the SBOM lists as well. */
    production: (): string =>
      render(
        [...installed]
          .filter(([, { dev, devOptional }]) => !dev && !devOptional)
          .map(([dir]) => dir),
      ),

    /** The directory of a hoisted package by its name. */
    dirOf: (name: string): string => `${MODULES}/${name}`,

    /** The installed package a file belongs to. */
    packageOf(file: string): string | undefined {
      for (
        let dir = relative(root, dirname(file));
        dir !== "." && !dir.startsWith("..");
        dir = dirname(dir)
      ) {
        if (installed.has(dir)) return dir;
      }

      return undefined;
    },
  };
}
