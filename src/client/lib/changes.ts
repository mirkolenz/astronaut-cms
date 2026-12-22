import i18n from "i18next";
import { call } from "@/client/lib/api";
import config from "@/client/lib/config";
import { components } from "virtual:astronaut-cms/user-config";
import { libraryDirectories } from "@/shared/media";
import { stripMediaPrefix } from "@/shared/paths";
import { globEntry, type FileChange } from "@/shared/types";
import { collectionLabel } from "@/client/lib/collections";
import { toLabel } from "@/shared/labels";
import { targetKey, type Reference, type Target } from "@/shared/references";

/** A changed file mapped back onto the content model the user recognizes. */
interface DescribedChange extends FileChange {
  /** Collection the file belongs to, when it is a collection entry. */
  collection?: string;
  /** Entry id, for a one-file-per-entry (glob) collection. */
  entryId?: string;
  /** What to show as the change's name. */
  label: string;
}

/** What content references the file at a repository path as. */
function targetAt(path: string): Target | null {
  const { collection, entryId } = describeChange({ path, kind: "modified" });

  if (collection) return entryId ? { collection, id: entryId } : null;

  const file = stripMediaPrefix(path, config.media.repo.directory);

  return file === null ? null : { library: "repo", path: file };
}

/** What discarding a change takes away and content may reference: the file it added, or renamed to. */
export const discardTarget = ({ kind, path }: FileChange): Target | null =>
  kind === "added" || kind === "renamed" ? targetAt(path) : null;

/** What the changes other than `change` deleted or renamed, which the content its discard restores may reference. */
export function missingTargets(changes: readonly FileChange[], change: FileChange): Target[] {
  const others = changes.filter(({ path }) => path !== change.path);
  const targetsOf = (path: string | undefined) =>
    path === undefined ? [] : (targetAt(path) ?? []);
  // Another file may go by the same id, such as in another format.
  const kept = new Set(
    others
      .flatMap(({ kind, path }) => (kind === "deleted" ? [] : targetsOf(path)))
      .map((target) => targetKey(target)),
  );

  return others
    .flatMap(({ kind, path, previousPath }) =>
      kind === "deleted" ? targetsOf(path) : kind === "renamed" ? targetsOf(previousPath) : [],
    )
    .filter((target) => !kept.has(targetKey(target)));
}

/** The references to `targets` that discarding a change restores. */
export async function restoredReferences(
  { path, previousPath = path }: FileChange,
  digest: string,
  targets: readonly Target[],
): Promise<Reference[]> {
  // Only content references anything, so no other file is fetched.
  if (!describeChange({ path: previousPath, kind: "modified" }).collection) return [];

  const { before } = await call("getChangeDetail", { path, digest });

  // Left out of a large file, which is no sign of it having no references.
  if (before?.text === undefined) throw new Error(i18n.t(($) => $.changes.unavailableFile));

  const { scanFile } = await import("@/shared/mentions");
  const scanned = await scanFile({ ...config, components }, previousPath, before.text, targets);

  return scanned.flatMap(({ entry, mentions }) =>
    mentions.map(({ where, declared }) => ({
      collection: entry.collection,
      entryId: entry.id,
      where,
      declared,
    })),
  );
}

/**
 * Backends report changes as repository paths, which is the wrong vocabulary for
 * someone who thinks in entries and images. This maps a path back to the
 * collection entry or asset it holds, falling back to the raw path for anything
 * outside the content model.
 */
export function describeChange(change: FileChange): DescribedChange {
  const { path } = change;

  for (const [name, col] of Object.entries(config.collections)) {
    const label = collectionLabel(name);

    if (col.loaderFileName) {
      if (path === col.loaderFileName) return { ...change, collection: name, label };
      continue;
    }

    // Bases may nest, a singleton's often holding other collections, so only a loaded file counts.
    const entry = globEntry(col, path);

    if (entry) {
      return {
        ...change,
        collection: name,
        entryId: entry.id,
        // The one entry of a plain singleton is the collection itself.
        label:
          col.fixedEntries?.length === 1
            ? label
            : `${label} / ${entry.id.split("/").map(toLabel).join(" / ")}`,
      };
    }
  }

  const media = libraryDirectories(config.media)
    .map((dir) => stripMediaPrefix(path, dir))
    .find((label) => label != null);

  return { ...change, label: media ?? path };
}
