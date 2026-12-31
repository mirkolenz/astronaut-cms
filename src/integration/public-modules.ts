import type { icons } from "lucide-react";
import { join } from "pathe";
import type { ContentCheck } from "@/integration/check-content";
import { ASTRO_IMAGE_FORMATS } from "@/shared/image-formats";
import { libraryDirectories, libraryFile, type MediaRefConfig } from "@/shared/media";

/** The only site code imported by the public editor bundle. */
export interface PublicUI {
  clientPath: string | null;
  lucide: (keyof typeof icons)[];
  /** The component file of each page of `sidebar`, by key. */
  pages: Record<string, string>;
}

interface PublicAssets {
  media: MediaRefConfig;
  rootDir: string;
  referenced: ContentCheck["referenced"] | null;
}

/** The virtual modules of what the site shares with the browser, its islands included. */
export function publicModules(ui: PublicUI, assets: PublicAssets): Record<string, () => string> {
  return {
    "virtual:astronaut-cms/ui": () => publicModule(ui),
    "virtual:astronaut-cms/media": () => `export const media = ${JSON.stringify(assets.media)};`,
    "virtual:astronaut-cms/images": () => generateAssetsModule("image", assets),
    "virtual:astronaut-cms/files": () => generateAssetsModule("file", assets),
  };
}

/** The public bundle has no access to the editor's session configuration. */
function publicModule({ lucide, pages, clientPath }: PublicUI): string {
  const names = lucide.join(", ");

  return `\
${names ? `import { ${names} } from "lucide-react";` : ""}
${clientPath ? `import * as client from ${JSON.stringify(clientPath)};` : "const client = {};"}
const { hooks = {}, icons: custom } = client;
export { hooks };
export const icons = { ${[...lucide, "...custom"].join(", ")} };
export const pages = ${lazyImports(pages)};`;
}

/** Loads a file as its URL, never inlined as a data URL, which would lose its name as a download. */
const FILE_QUERY = "?url&no-inline";

/** A path as a glob that matches it literally, as a directory may hold glob syntax. */
const escapeGlob = (path: string): string => path.replace(/[\\()[\]{}*?!+@|]/g, "\\$&");

/** Bundle exactly the referenced files of this kind. Dev globs the library so new uploads resolve immediately. */
function generateAssetsModule(
  kind: "image" | "file",
  { media, rootDir, referenced }: PublicAssets,
): string {
  const query = kind === "file" ? FILE_QUERY : undefined;

  if (referenced) {
    const files = Object.fromEntries(
      referenced.flatMap((ref) => {
        const key = ref.kind === kind && libraryFile(ref.location, media);

        return key ? [[key.normalize("NFC"), join(rootDir, key) + (query ?? "")]] : [];
      }),
    );

    return `export default ${lazyImports(files)};`;
  }

  const pattern = kind === "image" ? `**/*.{${ASTRO_IMAGE_FORMATS.join(",")}}` : "**/*";
  const paths = libraryDirectories(media).map((dir) => `${escapeGlob(join("/", dir))}/${pattern}`);

  return `export default import.meta.glob(${JSON.stringify(paths)}, ${JSON.stringify({ caseSensitive: false, query })});`;
}

/** A function importing `path` on first use. */
export const lazyImport = (path: string) => `() => import(${JSON.stringify(path)})`;

/** An object literal importing the file of each key on first use. */
export function lazyImports(modules: Record<string, string>): string {
  const entries = Object.entries(modules).map(
    ([key, path]) => `${JSON.stringify(key)}: ${lazyImport(path)}`,
  );

  return `{ ${entries.join(", ")} }`;
}
