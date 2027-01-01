/**
 * `astro dev` keeps the object store in its dev directory. A markdown image or
 * link under `publicUrl` belongs to the markdown processor, so it is rewritten
 * before astro collects it: an image into a path relative to the entry, which
 * astro optimizes like any local image, and a link into the dev server's URL.
 */
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "pathe";
import type { Definition, Image, ImageReference, Link, LinkReference, Nodes, Root } from "mdast";
import { addMarkdownPlugin, type SatteriDocument } from "@/integration/markdown-processor";
import { encodeKeyPath, mediaPath, type MediaRefConfig } from "@/shared/media";
import { descendants, effectiveDefinitions } from "@/shared/markdown-images";

/** Where a markdown image or link to `url`, written in `file`, points in dev, or null to leave it. */
type DevMediaRewrite = (kind: "image" | "link", url: string, file: string) => string | null;

export function devMediaRewrite(
  media: MediaRefConfig,
  rootDir: string,
  base: string,
): DevMediaRewrite {
  return (kind, url, file) => {
    const location = mediaPath(url, media);
    const directory = media.s3?.directory;

    if (location?.library !== "s3" || directory == null) return null;

    if (kind === "link") return join("/", base, directory, encodeKeyPath(location.path));

    // Explicitly relative, as astro reads a markdown image path.
    return `./${relative(dirname(file), join(rootDir, directory, location.path))}`;
  };
}

/** The inline node a reference becomes, null where its URL stays. An image and a link to one definition need different URLs. */
function inlined(
  node: ImageReference | LinkReference,
  definitions: Map<string, Definition>,
  rewrite: DevMediaRewrite,
  file: string,
): Image | Link | null {
  const definition = definitions.get(node.identifier);

  if (!definition) return null;

  const { title } = definition;

  if (node.type === "imageReference") {
    const url = rewrite("image", definition.url, file);

    return url ? { type: "image", url, alt: node.alt, title } : null;
  }

  const url = rewrite("link", definition.url, file);

  return url ? { type: "link", url, title, children: node.children } : null;
}

/** What a Sätteri visitor needs of its context, which carries much more. */
interface SatteriVisit {
  setField(node: Image | Link, key: "url", value: string): void;
  replaceNode(node: ImageReference | LinkReference, content: Image | Link): void;
}

/** The rewrite as a Sätteri mdast plugin, left out of a document with no file to be relative to. */
function satteriPlugin(rewrite: DevMediaRewrite) {
  return ({ fileURL }: SatteriDocument) => {
    if (!fileURL) return null;

    const file = fileURLToPath(fileURL);
    let definitions = new Map<string, Definition>();
    const visit = (node: Image | Link, ctx: SatteriVisit): void => {
      const url = rewrite(node.type, node.url, file);

      if (url) ctx.setField(node, "url", url);
    };
    const visitReference = (node: ImageReference | LinkReference, ctx: SatteriVisit): void => {
      const inline = inlined(node, definitions, rewrite, file);

      if (inline) ctx.replaceNode(node, inline);
    };

    return {
      name: "astronaut-cms:dev-media",
      before: (root: Root) => {
        definitions = effectiveDefinitions(root);
      },
      image: visit,
      link: visit,
      imageReference: visitReference,
      linkReference: visitReference,
    };
  };
}

/** The rewrite as a remark plugin, for the `unified()` processor. */
function remarkPlugin(rewrite: DevMediaRewrite) {
  return () => (tree: Nodes, file: { path?: string }) => {
    if (!file.path) return;

    const definitions = effectiveDefinitions(tree);

    for (const node of descendants(tree)) {
      if (node.type === "image" || node.type === "link") {
        node.url = rewrite(node.type, node.url, file.path) ?? node.url;
      } else if (node.type === "imageReference" || node.type === "linkReference") {
        Object.assign(node, inlined(node, definitions, rewrite, file.path));
      }
    }
  };
}

/** Adds the rewrite to astro's markdown processor. False for an unknown one. */
export const addDevMediaPlugin = (
  processor: Parameters<typeof addMarkdownPlugin>[0],
  rewrite: DevMediaRewrite,
): boolean =>
  addMarkdownPlugin(processor, {
    satteri: satteriPlugin(rewrite),
    unified: remarkPlugin(rewrite),
  });
