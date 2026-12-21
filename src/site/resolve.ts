import { media } from "virtual:astronaut-cms/media";
import { libraryFile, mediaPath } from "@/shared/media";

/** Separate entry points keep each resolver's imports out of builds that use only the other. */
export function assetResolver<T>(
  kind: "image" | "file",
  loaders: Record<string, () => Promise<{ default: T }>>,
) {
  // Match libraryFile even when macOS reports a decomposed name.
  const files = new Map(Object.entries(loaders).map(([key, load]) => [key.normalize("NFC"), load]));

  return async (ref: string, base?: string): Promise<T | string> => {
    const location = mediaPath(ref, media, base);

    if (!location) {
      const relative = base == null && !ref.startsWith("/") && !URL.canParse(ref);

      throw new Error(
        `CMS ${kind} "${ref}" is not in a media library.${relative ? " A relative path needs a base, such as entry.filePath." : ""}`,
      );
    }

    const key = libraryFile(location, media);

    // An object-store URL is already public, except in dev with a local copy.
    if (key == null) return ref;

    const load = files.get(key.normalize("NFC"));

    if (!load) {
      throw new Error(
        `CMS ${kind} "${key}" not found. A build bundles only the library files content references, so import one that only code uses directly.`,
      );
    }

    return (await load()).default;
  };
}
