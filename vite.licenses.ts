import { resolve } from "node:path";
import type { Plugin } from "vite";
import { licenses, type LicenseOptions } from "./licenses.ts";

interface ThirdPartyLicenses extends LicenseOptions {
  fileName: string;
  /**
   * The packages whose code ships though the module graph misses it, such as the CSS Tailwind
   * inlines or what the prebuilt bundle of another package inlines.
   */
  inlined?: string[];
  /** The server environments, whose output ships with the production packages npm installs. */
  servers?: string[];
}

/**
 * Writes `fileName` with the third-party notices next to the output of the client,
 * for the packages its chunks, assets and workers inline and the `inlined` ones,
 * and of each server, for every production package.
 */
export function thirdPartyLicenses({
  fileName,
  inlined = [],
  servers = [],
  ...options
}: ThirdPartyLicenses): Plugin {
  // The files the workers inline, which Vite bundles before the chunks that load them.
  const workerFiles = new Set<string>();
  let notices: ReturnType<typeof licenses> | undefined;

  const plugin: Plugin = {
    name: "third-party-licenses",
    apply: "build",
    config: () => ({ worker: { plugins: () => [plugin] } }),
    configResolved(config) {
      const unknown = servers.filter((name) => !(name in config.environments));

      if (unknown.length > 0) throw new Error(`No environments named ${unknown.join(", ")}.`);
    },
    generateBundle(_, bundle) {
      const { name, config } = this.environment;
      const current = (notices ??= licenses(config.root, options));

      if (servers.includes(name)) {
        this.emitFile({ type: "asset", fileName, source: current.production() });

        return;
      }

      if (config.consumer !== "client") return;

      const files = Object.values(bundle).flatMap((output) =>
        output.type === "chunk"
          ? output.moduleIds.map((id) => id.split("?")[0] ?? id)
          : output.originalFileNames.map((file) => resolve(config.root, file)),
      );

      if (config.isWorker) {
        for (const file of files) workerFiles.add(file);

        return;
      }

      const dirs = [...files, ...workerFiles].flatMap((file) => current.packageOf(file) ?? []);
      const source = current.render([...dirs, ...inlined.map(current.dirOf)]);
      this.emitFile({ type: "asset", fileName, source });
    },
  };

  return plugin;
}
