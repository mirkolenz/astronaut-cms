import { esmExternalRequirePlugin, type Plugin } from "vite";
import sharp from "sharp";
import { owningPackage } from "./src/integration/licenses.ts";

/** A declaration file, such as those the dts plugin generates and bundles. */
const DECLARATION = /\.d\.[cm]?ts$/;

interface DependencyPolicy {
  /** This package, whose own modules are always compiled in. */
  self: string;
  /** Packages left for the site to install and resolve. */
  external: Iterable<string>;
  /** Fails the build on any other package rather than compiling it in. */
  strict?: boolean;
  /**
   * Packages the declarations may name besides `external`, such as the optional
   * peers whose code is compiled in but whose types a site installs if it wants them.
   */
  types?: Iterable<string>;
}

/** The package a bare specifier names, such as `@base-ui/react` for `@base-ui/react/button`. */
const packageName = (specifier: string): string =>
  specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");

/**
 * Decides per import whether a package is compiled in, from the package the
 * import resolves to rather than from how the specifier is spelled, so subpaths,
 * aliases and type packages are all judged by the package that owns them.
 * Specifiers with a scheme (`node:`, `virtual:`, `astro:`) are the host's.
 * The CommonJS packages compiled in then import the externals they require,
 * since an ES module has no `require`.
 *
 * A declaration never compiles in another package's: bundling declarations is
 * unreliable, so a type stays an import, which fails the build unless a site
 * can install the package it names.
 */
export function dependencyPolicy({
  self,
  external,
  strict = false,
  types = [],
}: DependencyPolicy): [Plugin, ReturnType<typeof esmExternalRequirePlugin>] {
  const externals = new Set(external);
  const named = new Set([...externals, ...types]);

  const policy: Plugin = {
    name: "dependency-policy",
    resolveId: {
      // Ahead of the dts plugin, so declarations are judged by the same policy.
      order: "pre",
      // A path stays in the package of its importer, which was judged already.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(id, importer, options) {
        if (!importer) return null;

        if (URL.canParse(id)) return { id, external: true };

        const declaration = DECLARATION.test(importer);
        // A declaration may name a subpath that only declares types, such as
        // `class-variance-authority/types`, which Vite's resolver cannot find.
        const resolved = await this.resolve(id, importer, { ...options, skipSelf: true }).catch(
          (error: unknown) => {
            if (declaration) return null;

            throw error;
          },
        );

        if (resolved?.external) return resolved;

        const owner = resolved ? owningPackage(resolved.id)?.name : packageName(id);

        if (!owner || owner === self) return resolved;

        if (declaration) {
          if (!named.has(owner) && !named.has(`@types/${owner}`)) {
            this.error(`${importer} names a type of ${owner}, which a site does not install.`);
          }

          return { id, external: true };
        }

        if (externals.has(owner)) return { id, external: true };

        if (strict)
          this.error(`${importer} imports "${id}" of ${owner}, which is not a dependency.`);

        return resolved;
      },
    },
  };

  const requires = esmExternalRequirePlugin({
    external: [...externals].map((name) => new RegExp(`^${RegExp.escape(name)}(/|$)`)),
  });

  return [policy, requires];
}

/** Shrinks the PNG images a build emits to at most `width` pixels. */
export function shrinkImages(width: number): Plugin {
  return {
    name: "shrink-images",
    apply: "build",
    async generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "asset" || !output.fileName.endsWith(".png")) continue;

        output.source = await sharp(output.source)
          .resize({ width, withoutEnlargement: true })
          .png({ palette: true })
          .toBuffer();
      }
    },
  };
}

/**
 * Resolves each of `aliases` to its stand-in, matched exactly so a stand-in can
 * still import the subpaths of what it replaces. Scoped to one environment,
 * which `resolve.alias` cannot be.
 */
export function environmentAliases(environment: string, aliases: Record<string, string>): Plugin {
  const targets = new Map(Object.entries(aliases));

  return {
    name: "environment-aliases",
    applyToEnvironment: ({ name }) => name === environment,
    resolveId: {
      order: "pre",
      filter: { id: [...targets.keys()].map((id) => new RegExp(`^${RegExp.escape(id)}$`)) },
      handler: (id) => targets.get(id),
    },
  };
}

/**
 * Fails the build of an environment when its `entry` loads one of `packages` up front,
 * which only a dynamic import may bring in, and names the imports that lead there.
 */
export function deferPackages(environment: string, entry: string, packages: string[]): Plugin {
  return {
    name: "defer-packages",
    apply: "build",
    applyToEnvironment: ({ name }) => name === environment,
    buildEnd(error) {
      if (error) return;

      // Each module by the imports leading to it. A map also iterates over what is added meanwhile.
      const paths = new Map([[entry, [entry]]]);

      for (const [id, path] of paths) {
        const owner = owningPackage(id)?.name;

        if (owner && packages.includes(owner))
          this.error(`${owner} has to load on demand, but is imported by:\n${path.join("\n")}`);

        for (const imported of this.getModuleInfo(id)?.importedIds ?? [])
          if (!paths.has(imported)) paths.set(imported, [...path, imported]);
      }
    },
  };
}

/**
 * Fails a build in which a module outside `paths` imports a file or directory of them at runtime,
 * which a type import does not. Only an entry of its own brings such code into a build.
 */
export function isolateModules(paths: string[]): Plugin {
  const isolated = (id: string) => paths.some((path) => id === path || id.startsWith(`${path}/`));

  return {
    name: "isolate-modules",
    buildEnd(error) {
      if (error) return;

      for (const id of this.getModuleIds()) {
        if (DECLARATION.test(id) || !isolated(id)) continue;

        const { importers = [], dynamicImporters = [] } = this.getModuleInfo(id) ?? {};
        // The dts plugin loads the source of a declaration without importing it.
        const importer = [...importers, ...dynamicImporters].find((from) => !isolated(from));

        if (importer) this.error(`${importer} must not bring ${id} into this build.`);
      }
    },
  };
}
