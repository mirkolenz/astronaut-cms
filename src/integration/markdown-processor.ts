import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AstroConfig } from "astro";
import type { Root } from "mdast";
import type { Plugin } from "vite";
import { VERSION } from "@/shared/auth";
import { validateTree } from "@/shared/body-validation";
import { formatDiagnostic } from "@/shared/diagnostics";
import type { ComponentSchemaMap } from "@/shared/field-schema";

type Processor = AstroConfig["markdown"]["processor"];

/** What a Sätteri plugin learns of the document it is made for. */
export interface SatteriDocument {
  fileURL: URL | undefined;
}

/** Where each processor takes its plugins. */
const PLUGIN_OPTIONS = { satteri: "mdastPlugins", unified: "remarkPlugins" };

/**
 * Extends the options of astro's markdown processor in place, as it reads them when it renders,
 * with a plugin in the form each takes. False for an unknown processor.
 */
export function addMarkdownPlugin(
  { name, options }: Pick<Processor, "name" | "options">,
  plugins: Record<keyof typeof PLUGIN_OPTIONS, unknown>,
  { first = false } = {},
): boolean {
  if (name !== "satteri" && name !== "unified") return false;

  const key = PLUGIN_OPTIONS[name];
  const existing: unknown = Reflect.get(options, key);
  const others: unknown[] = Array.isArray(existing) ? existing : [];
  const plugin = plugins[name];

  return Reflect.set(options, key, first ? [plugin, ...others] : [...others, plugin]);
}

/**
 * Fails a build on a body of `files` with markup the CMS refuses, as the site's own parser reads it.
 * The CMS's may read the same text as harmless, and what decides is what ends up on the page.
 * A body that no check has seen fails the build too, so a parser the CMS cannot extend is an error rather than a gap.
 */
export function bodyGuard(files: string[], components: ComponentSchemaMap) {
  // Vite names a file by its real path, the content loader by the one below the site's root.
  const managed = new Set(files.flatMap((file) => [file, realpathSync(file)]));
  const checked = new Set<string>();
  const check = (root: Root, file: string | undefined): void => {
    if (!file || !managed.has(file)) return;

    const [problem] = validateTree(root, components).diagnostics;

    if (problem) throw new Error(`astronaut-cms: ${file}: ${formatDiagnostic(problem)}`);

    checked.add(file);
  };

  // Astro keeps rendered Markdown until its config changes, which the version makes an update of the CMS do.
  const name = `astronaut-cms:bodies@${VERSION}`;

  const plugin: Plugin = {
    name: "astronaut-cms:bodies",
    transform: {
      filter: { id: /\.mdx$/ },
      // After the compilation, which runs in a plugin enforced earlier.
      handler(_, id) {
        if (managed.has(id) && !checked.has(id)) {
          this.error(
            `astronaut-cms: ${id} was compiled without a check of its content. Set the processor and its plugins on \`markdown.processor\` instead of \`mdx()\`.`,
          );
        }
      },
    },
  };

  return {
    plugin,

    /** Adds the check to the processor of the final config, as another integration may replace it until then. */
    async install(processor: Processor): Promise<void> {
      addMarkdownPlugin(
        processor,
        {
          satteri: {
            name,
            before: (root: Root, { fileURL }: SatteriDocument) =>
              check(root, fileURL && fileURLToPath(fileURL)),
          },
          unified: [
            () =>
              (tree: Root, { path }: { path?: string }) =>
                check(tree, path),
            name,
          ],
        },
        // Ahead of the site's own plugins, which may add markup of theirs.
        { first: true },
      );

      const markdown = files.find((file) => file.endsWith(".md"));

      if (!markdown) return;

      // Astro renders Markdown where no plugin can tell whether the check ran, so a trial proves that it does.
      const renderer = await processor.createRenderer({});

      // The site's own plugins may fail on an empty document, by then the check has run.
      await renderer.render("", { fileURL: pathToFileURL(markdown) }).catch(() => undefined);

      if (!checked.has(markdown)) {
        throw new Error(
          `astronaut-cms: The CMS cannot check content with the Markdown processor "${processor.name}". Use satteri() or unified().`,
        );
      }
    },
  };
}
