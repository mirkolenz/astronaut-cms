import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "pathe";
import { isErrnoCode } from "@/server/storage/types";

/** Every file below `directory`, relative to it, a symlink by what it points to. A missing directory throws. */
export async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(entry.parentPath, entry.name);
      // A dangling link is nothing to list.
      const isFile = entry.isSymbolicLink()
        ? await stat(path).then(
            (stats) => stats.isFile(),
            () => false,
          )
        : entry.isFile();

      return isFile ? [relative(directory, path)] : [];
    }),
  );

  return files.flat();
}

/** The hex digest of a file's bytes, streamed. */
export async function hashFile(path: string, algorithm: "md5" | "sha256"): Promise<string> {
  const hash = createHash(algorithm);

  for await (const chunk of createReadStream(path)) hash.update(chunk);

  return hash.digest("hex");
}

/**
 * Moves the file at `source` to `target`, refusing an occupied target with `EEXIST`.
 * An empty file claims the name in one step, then the rename replaces it whole.
 * Never a hard link, since a watcher loses track of a file whose other name is removed.
 */
export async function claim(source: string, target: string): Promise<void> {
  await writeFile(target, "", { flag: "wx" });

  try {
    await rename(source, target);
  } catch (error) {
    await rm(target);

    throw error;
  }
}

/** {@link claim}s a content-named `target`, one already holding the same bytes being as good. */
export async function claimContent(source: string, target: string): Promise<void> {
  try {
    await claim(source, target);
  } catch (error) {
    if (
      !isErrnoCode(error, "EEXIST") ||
      (await hashFile(source, "sha256")) !== (await hashFile(target, "sha256"))
    ) {
      throw error;
    }

    await rm(source);
  }
}

/** Writes `content` beside `path` and moves it into place whole. `exclusive` refuses an existing `path` with `EEXIST`. */
export async function writeAtomic(
  path: string,
  content: Parameters<typeof writeFile>[1],
  { exclusive = false }: { exclusive?: boolean } = {},
): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}.tmp`);

  await mkdir(dirname(path), { recursive: true });

  try {
    await writeFile(temp, content);

    await (exclusive ? claim : rename)(temp, path);
  } catch (error) {
    await rm(temp, { force: true });

    throw error;
  }
}
