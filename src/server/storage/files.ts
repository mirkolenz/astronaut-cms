import { readdir } from "node:fs/promises";
import { join, relative } from "pathe";
import { found } from "@/server/storage/types";

/** Every file below `directory`, relative to it, and none for a directory that does not exist. */
export async function listFiles(directory: string): Promise<string[]> {
  const entries = await found(readdir(directory, { withFileTypes: true, recursive: true }));

  return (entries ?? [])
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)));
}
