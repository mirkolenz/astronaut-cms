/**
 * `astro dev` keeps the object store in its dev directory and never reaches the
 * bucket. Components and `Image.astro` resolve a reference there through
 * `astronaut-cms/assets`, but a markdown image or link belongs to the markdown
 * processor, so this rewrites one under `publicUrl` before astro collects it:
 * an image into a path relative to the entry, which astro then imports and
 * optimizes like any local image, and a link into the URL the dev server
 * serves the file under.
 */
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "pathe";
import type { Image, Link, Nodes } from "mdast";
import { encodeKeyPath, mediaPath, type MediaRefConfig } from "@/shared/media";
import { descendants } from "@/shared/markdown-images";

/** Where a markdown image or link written in `file` points in dev, or null to leave it. */
export type DevMediaRewrite = (node: Image | Link, file: string) => string | null;

export function devMediaRewrite(
  media: MediaRefConfig,
  rootDir: string,
  base: string,
): DevMediaRewrite {
  return (node, file) => {
    const location = mediaPath(node.url, media);
    const directory = media.s3?.directory;

    if (location?.library !== "s3" || directory == null) return null;

    if (node.type === "link") return join("/", base, directory, encodeKeyPath(location.path));

    // Explicitly relative, as astro reads a markdown image path.
    return `./${relative(dirname(file), join(rootDir, directory, location.path))}`;
  };
}

/** What a Sätteri visitor needs of its context, which carries much more. */
interface SatteriVisit {
  setField(node: Image | Link, key: "url", value: string): void;
}

/** The rewrite as a Sätteri mdast plugin, left out of a document with no file to be relative to. */
function satteriPlugin(rewrite: DevMediaRewrite) {
  return ({ fileURL }: { fileURL: URL | undefined }) => {
    if (!fileURL) return null;

    const file = fileURLToPath(fileURL);
    const visit = (node: Image | Link, ctx: SatteriVisit): void => {
      const url = rewrite(node, file);

      if (url) ctx.setField(node, "url", url);
    };

    return { name: "astronaut-cms:dev-media", image: visit, link: visit };
  };
}

/** The rewrite as a remark plugin, for the `unified()` processor. */
function remarkPlugin(rewrite: DevMediaRewrite) {
  return () => (tree: Nodes, file: { path?: string }) => {
    if (!file.path) return;

    for (const node of descendants(tree)) {
      if (node.type !== "image" && node.type !== "link") continue;

      node.url = rewrite(node, file.path) ?? node.url;
    }
  };
}

/** Where each processor takes its plugins, and the rewrite in its plugin form. */
const HOOKS = new Map<string, { key: string; plugin: (rewrite: DevMediaRewrite) => unknown }>([
  ["satteri", { key: "mdastPlugins", plugin: satteriPlugin }],
  ["unified", { key: "remarkPlugins", plugin: remarkPlugin }],
]);

/**
 * Adds the rewrite to astro's markdown processor, which `.mdx` shares unless
 * configured otherwise. The processor reads its options when it renders, so
 * they are extended in place. False for a processor this does not know.
 */
export function addDevMediaPlugin(
  processor: { name: string; options: object },
  rewrite: DevMediaRewrite,
): boolean {
  const hook = HOOKS.get(processor.name);

  if (!hook) return false;

  const plugins: unknown = Reflect.get(processor.options, hook.key);

  Reflect.set(processor.options, hook.key, [
    ...(Array.isArray(plugins) ? plugins : []),
    hook.plugin(rewrite),
  ]);

  return true;
}
