import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "pathe";
import type { Plugin, Rolldown } from "vite";

/** The license of an installed package. */
export interface License {
  name: string;
  version: string;
  identifier?: string;
  text?: string;
}

/** The notices the package's build writes beside the admin's entries, as Markdown. */
const LICENSES_FILE = "THIRD_PARTY_LICENSES.md";

const BOOTSTRAP = "astronaut-cms/bootstrap";

/** A license file by its conventional name, such as `LICENSE`, `LICENCE.md` or `COPYING`. */
const LICENSE_FILE = /^(licen[cs]e|copying)/i;

/** The file npm's `"license": "SEE LICENSE IN <file>"` names. */
const SEE_LICENSE_IN = /^SEE LICEN[CS]E IN (.+)$/i;

/** The entry of the package installed in `dir`, its text read from the file its manifest or the convention names. */
export async function packageLicense(dir: string): Promise<License> {
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    license?: unknown;
  };
  const { name, version } = manifest;
  // Legacy manifests may hold an object such as `{ "type": "MIT" }`.
  const license = typeof manifest.license === "string" ? manifest.license : undefined;
  const file =
    license?.match(SEE_LICENSE_IN)?.[1] ??
    (await readdir(dir, { withFileTypes: true })).find(
      (entry) => entry.isFile() && LICENSE_FILE.test(entry.name),
    )?.name;
  const text = file && (await readFile(join(dir, file), "utf8"));

  return { name, version, identifier: license, text };
}

/** The notices as Markdown sections, each package once and sorted by name. */
function render(entries: License[]): string {
  const unique = new Map(entries.map((e) => [`${e.name}@${e.version}`, e]));
  const sections = [...unique.values()]
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(({ name, version, identifier, text }) => {
      const heading = `## ${name} ${version}${identifier ? ` (${identifier})` : ""}`;

      return text ? `${heading}\n\n${text.trim()}` : heading;
    });

  return sections.join("\n\n");
}

interface OwningPackage {
  dir: string;
  name: string;
}

const owners = new Map<string, OwningPackage | null>();

/** The package a module belongs to, skipping manifests without a name such as `{"type": "module"}`. */
export function owningPackage(file: string): OwningPackage | null {
  const dir = dirname(file);
  const cached = owners.get(dir);

  if (cached !== undefined) return cached;

  const manifest = join(dir, "package.json");
  const name =
    existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name;
  const found = name ? { dir, name } : dir === dirname(dir) ? null : owningPackage(dir);
  owners.set(dir, found);

  return found;
}

/** The chunks a page that loads `entry` may load. */
function reachable(
  entry: Rolldown.OutputChunk,
  bundle: Rolldown.OutputBundle,
): Set<Rolldown.OutputChunk> {
  const chunks = new Set<Rolldown.OutputChunk>();
  const visit = (chunk: Rolldown.OutputChunk) => {
    if (chunks.has(chunk)) return;

    chunks.add(chunk);

    for (const file of [...chunk.imports, ...chunk.dynamicImports]) {
      const next = bundle[file];

      if (next?.type === "chunk") visit(next);
    }
  };
  visit(entry);

  return chunks;
}

/**
 * Serves the notices of everything the admin ships at `path` under `base`: those
 * the package's build compiled in, and in a site's build the packages it bundles
 * into the admin, such as React and what `cms.config` imports.
 */
export function licensesPlugin(path: string, base: string): Plugin {
  const own = async () => {
    const dir = dirname(fileURLToPath(import.meta.resolve(BOOTSTRAP)));

    return readFile(join(dir, LICENSES_FILE), "utf8");
  };

  return {
    name: "astronaut-cms:licenses",

    configureServer(server) {
      server.middlewares.use(join("/", base, path), (_req, res, next) => {
        own().then((notices) => {
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(notices);
        }, next);
      });
    },

    async generateBundle(_, bundle) {
      // Only the client bundles the admin.
      if (this.environment.name !== "client") return;

      const bootstrap = await this.resolve(BOOTSTRAP);

      if (!bootstrap) return;

      const entry = Object.values(bundle).find(
        (chunk): chunk is Rolldown.OutputChunk =>
          chunk.type === "chunk" && chunk.moduleIds.includes(bootstrap.id),
      );

      // Only a deployed admin is bundled.
      if (!entry) return;

      const dirs = new Set<string>();

      for (const chunk of reachable(entry, bundle)) {
        for (const id of chunk.moduleIds) {
          const dir = id.startsWith("\0") ? null : owningPackage(id)?.dir;

          // The site's own modules are its to credit.
          if (dir && dir !== this.environment.config.root) dirs.add(dir);
        }
      }

      const [compiled, bundled] = await Promise.all([
        own(),
        Promise.all([...dirs].map(packageLicense)),
      ]);
      this.emitFile({
        type: "asset",
        fileName: relative("/", path),
        source: `${compiled.trimEnd()}\n\n${render(bundled)}\n`,
      });
    },
  };
}
