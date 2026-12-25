import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "astro/zod";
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

/** The site supplies these imports to the prebuilt admin. */
export const ADMIN_EXTERNALS = ["astro", "react", "react-dom", "lucide-react"];

/** A license file by its conventional name, such as `LICENSE`, `LICENCE.md` or `COPYING`. */
const LICENSE_FILE = /^(licen[cs]e|copying)/i;

/** The file npm's `"license": "SEE LICENSE IN <file>"` names. */
const SEE_LICENSE_IN = /^SEE LICEN[CS]E IN (.+)$/i;

const packageName = z.object({ name: z.string().optional() });
const packageInfo = z.object({
  name: z.string(),
  version: z.string(),
  license: z.unknown().optional(),
});

/** The entry of the package installed in `dir`, its text read from the file its manifest or the convention names. */
export async function packageLicense(dir: string): Promise<License> {
  const manifest = packageInfo.parse(JSON.parse(await readFile(join(dir, "package.json"), "utf8")));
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
    existsSync(manifest) && packageName.parse(JSON.parse(readFileSync(manifest, "utf8"))).name;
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
 * into the admin, including the selected Lucide icons and any custom pages.
 */
export function licensesPlugin(path: string, base: string): Plugin {
  const notices = async (dirs: Iterable<string>) => {
    const dir = dirname(fileURLToPath(import.meta.resolve(BOOTSTRAP)));
    const [compiled, bundled] = await Promise.all([
      readFile(join(dir, LICENSES_FILE), "utf8"),
      Promise.all([...dirs].map(packageLicense)),
    ]);

    return `${compiled.trimEnd()}\n\n${render(bundled)}\n`;
  };

  return {
    name: "astronaut-cms:licenses",

    configureServer(server) {
      // Dev has no output chunks to trace. Resolve the admin's external imports directly.
      const dirs = ADMIN_EXTERNALS.map((name) => {
        const owner = owningPackage(fileURLToPath(import.meta.resolve(name)));

        if (!owner) throw new Error(`Cannot find the package for ${name}.`);

        return owner.dir;
      });

      server.middlewares.use(join("/", base, path), (_req, res, next) => {
        notices(dirs).then((text) => {
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(text);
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

      this.emitFile({
        type: "asset",
        fileName: relative("/", path),
        source: await notices(dirs),
      });
    },
  };
}
