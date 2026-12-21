import { statSync } from "node:fs";
import { join } from "pathe";
import { errorMessage } from "@/shared/errors";
import { formatDiagnostic } from "@/shared/diagnostics";
import {
  mediaLibrary,
  remoteMediaUrl,
  type ClientMediaConfig,
  type MediaLocation,
} from "@/shared/media";
import type { ResolvableLeaf } from "@/shared/resolvable-leaves";
import { checkedAssets, unresolvable } from "@/shared/entry-assets";
import { checkEntry } from "@/shared/entry-checks";
import { inParallel } from "@/shared/parallel";
import { upstreamFetch } from "@/server/upstream";
import type { ContentEntry } from "@/integration/content-files";
import type { CollectionManifest } from "@/shared/types";

/** What {@link checkContent} finds. */
export interface ContentCheck {
  /** Content the admin would refuse to save, one line per finding. */
  problems: string[];
  /** Every library file a reference of the right form names, which a build bundles. */
  referenced: { kind: ResolvableLeaf["kind"]; location: MediaLocation }[];
}

/**
 * The entries on disk that the admin would refuse to save, and the library files
 * they reference. An editor could not save such an entry without removing what
 * they did not write, so the build refuses it where its author sees it.
 */
export async function checkContent(
  entries: ContentEntry[],
  rootDir: string,
  media: ClientMediaConfig,
): Promise<ContentCheck> {
  const checked = entries.map((entry) => {
    const { diagnostics, leaves } = checkEntry(entry.collection, {
      path: entry.file,
      data: entry.data,
      body: entry.body,
    });
    const assets = checkedAssets(leaves, entry.body?.images ?? [], media, entry.file);

    return { entry, diagnostics, assets };
  });
  const referenced = checked.flatMap(({ assets }) =>
    assets
      .filter((asset) => !asset.problem)
      .map(({ leaf, location }) => ({ kind: leaf.kind, location })),
  );
  const remote = await remoteFiles(
    referenced.map(({ location }) => location),
    media,
  );
  const statted = new Map<string, boolean>();
  const exists = (location: MediaLocation): boolean => {
    const directory = mediaLibrary(media, location.library).directory;

    if (directory == null) return remote.has(location.path);

    const path = join(rootDir, directory, location.path);
    const found = statted.get(path) ?? isRegularFile(path);

    statted.set(path, found);

    return found;
  };
  const problems = checked.flatMap(({ entry: { file, scope, body }, diagnostics, assets }) => {
    // A file collection holds many entries in one file, so its findings name the entry.
    const where = body ? file : `${file} (${scope})`;
    const missing = assets.flatMap((asset) =>
      asset.problem
        ? [asset.problem]
        : exists(asset.location)
          ? []
          : [unresolvable(asset.leaf, asset.location, media)],
    );

    return [...diagnostics, ...missing].map((d) => `${where}: ${formatDiagnostic(d)}`);
  });

  return { problems, referenced };
}

/** The object-store files among `locations` that `publicUrl` serves, which needs no credential. Empty in dev. */
async function remoteFiles(
  locations: MediaLocation[],
  media: ClientMediaConfig,
): Promise<Set<string>> {
  const found = new Set<string>();
  const s3 = media.s3;

  if (!s3 || s3.directory != null) return found;

  const paths = new Set(locations.filter((l) => l.library === "s3").map((l) => l.path));

  await inParallel([...paths], async (path) => {
    const response = await upstreamFetch(remoteMediaUrl(path, s3.publicUrl), {
      method: "HEAD",
    }).catch((error: unknown) => {
      throw new Error(`${path}: HEAD failed: ${errorMessage(error)}`, { cause: error });
    });

    if (response.ok) found.add(path);
    else if (response.status !== 404) throw new Error(`${path}: HEAD ${response.status}`);
  });

  return found;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** The fixed entries no file provides, an unreadable file being reported already for what it is. */
export function missingFixedEntries(
  collections: CollectionManifest,
  entries: ContentEntry[],
  unreadable: string[],
): { required: string[]; translations: string[] } {
  const present = new Set([...entries.map((entry) => entry.file), ...unreadable]);
  const required: string[] = [];
  const translations: string[] = [];

  for (const { name, fixedEntries } of Object.values(collections)) {
    for (const file of fixedEntries ?? []) {
      if (present.has(file.path)) continue;

      const missing = file.required ? required : translations;
      missing.push(`${file.path}: missing from collection "${name}".`);
    }
  }

  return { required, translations };
}
