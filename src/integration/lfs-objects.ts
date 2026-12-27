/**
 * Git LFS objects, fetched before anything reads the project, since a host that
 * clones without LFS leaves pointer files that the image pipeline reports as
 * corrupt images. `.lfsconfig` is not read, as anybody who can push gets to
 * point its servers at the build.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join, relative } from "pathe";
import { globFiles } from "@/integration/glob-files";
import type { ParsedCmsConfig } from "@/integration/config-schema";
import {
  LFS_TOKEN_ENV,
  LfsClient,
  lfsMatcher,
  lfsRemote,
  MAX_POINTER_SIZE,
  parsePointer,
  type LfsObject,
} from "@/server/lfs";
import { ApiError } from "@/server/errors";
import { backoff, inParallel, retrying } from "@/shared/parallel";
import { writeAtomic } from "@/server/storage/files";
import { found } from "@/server/storage/types";
import { errorMessage } from "@/shared/errors";
import { parseRepo } from "@/shared/repo";

/** Whether the project's `.gitattributes` routes a path through LFS, null when nothing is routed. */
export const lfsTracked = async (rootDir: string) =>
  lfsMatcher((await found(readFile(join(rootDir, ".gitattributes"), "utf8"))) ?? "");

/** Every pointer file below `rootDir`, outside `outDir`, on a path `tracked` takes, with the object it names. */
function findPointers(
  rootDir: string,
  outDir: string,
  tracked: (path: string) => boolean,
): { path: string; object: LfsObject }[] {
  // Hidden directories hold no site content, `node_modules` none of the project's,
  // and the build output only copies of it.
  const files = globFiles(
    rootDir,
    (entry) =>
      entry.name === "node_modules" ||
      entry.name.startsWith(".") ||
      join(entry.parentPath, entry.name) === outDir,
  );

  return files.flatMap((path) => {
    const repoPath = relative(rootDir, path);
    const candidate = tracked(repoPath) && statSync(path).size < MAX_POINTER_SIZE;
    const object = candidate ? parsePointer(readFileSync(path, "utf8")) : null;

    return object ? [{ path, object }] : [];
  });
}

const guidance = (count: number, reason: string): string =>
  `astronaut-cms: ${count} files are Git LFS pointers whose objects could not be fetched (${reason}). ` +
  "Have the host fetch them (Vercel: Settings › Git › Git Large File Storage, Netlify: the GIT_LFS_ENABLED environment variable, " +
  "GitHub Actions: `lfs: true` on actions/checkout, locally: `git lfs pull`), " +
  `or set ${LFS_TOKEN_ENV} to a token that reads the repository (GitHub: a fine-grained token with Contents read, GitLab: a project access token with read_repository).`;

/** How long to wait before asking again after a failure that may pass, as the server says or a growing pause. */
function passingWait(error: unknown, attempt: number): number | undefined {
  const passing =
    error instanceof ApiError
      ? error.code === "rateLimited" || error.code === "upstream"
      : // A connection that failed, or an answer that did not come in time.
        error instanceof TypeError || error instanceof DOMException;

  if (!passing) return undefined;

  const asked = error instanceof ApiError ? error.retryAfter : undefined;

  return asked === undefined ? backoff(attempt) : asked * 1000;
}

/** Check the bytes as they are written, before the atomic rename replaces the pointer. */
async function* verified(
  cached: string,
  object: LfsObject,
  path: string,
): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let size = 0;

  for await (const chunk of createReadStream(cached)) {
    hash.update(chunk);
    size += chunk.byteLength;
    yield chunk;
  }

  if (hash.digest("hex") !== object.oid) {
    await rm(cached, { force: true });

    throw new Error(
      `The Git LFS object of ${path} does not match its pointer. Removed the corrupt cache entry. Rebuild to download it again.`,
    );
  }

  if (size !== object.size) {
    throw new Error(
      `The Git LFS pointer of ${path} declares ${object.size} bytes, but the object has ${size}.`,
    );
  }
}

/**
 * Replaces every pointer file with its object, written beside it and moved into
 * place once complete, and answers how many it replaced.
 * `cacheDir` keeps the objects, so a later build downloads only missing ones.
 * `token` reads the repository where it is private.
 */
export async function fetchLfsObjects(
  rootDir: string,
  outDir: string,
  cacheDir: string,
  storage: ParsedCmsConfig["storage"],
  token: string | undefined,
): Promise<number> {
  const tracked = await lfsTracked(rootDir);

  // Without a rule routing anything through LFS, there is nothing to walk the project for.
  if (!tracked) return 0;

  const pointers = findPointers(rootDir, outDir, tracked);

  if (pointers.length === 0) return 0;

  if (storage.type === "local") {
    throw new Error(guidance(pointers.length, "local storage names no remote repository"));
  }

  const host =
    storage.type === "github" ? { type: storage.type, ...parseRepo(storage.repo) } : storage;
  const lfs = new LfsClient(lfsRemote(host, token));
  const cache = join(cacheDir, "lfs");
  const named = new Map(pointers.map(({ object }) => [object.oid, object]));
  const missing = [...named.values()].filter(({ oid }) => !existsSync(join(cache, oid)));
  // Awaited by every download, so a failed batch fails each of them.
  const downloads = retrying(() => lfs.downloads(missing), passingWait);
  const failures: unknown[] = [];

  await inParallel(missing, async (object) => {
    try {
      const download = (await downloads)(object);

      await retrying(
        async () => writeAtomic(join(cache, object.oid), await lfs.open(download)),
        passingWait,
      );
    } catch (error) {
      failures.push(error);
    }
  });

  const [failure] = failures;

  if (failures.length > 0) {
    throw new Error(guidance(failures.length, errorMessage(failure, "unknown error")), {
      cause: failure,
    });
  }

  // Finish all writes and evictions before returning a failure to the build.
  await inParallel(pointers, async ({ path, object }) => {
    const bytes = verified(join(cache, object.oid), object, relative(rootDir, path));

    await writeAtomic(path, bytes).catch((error: unknown) => failures.push(error));
  });

  if (failures.length) throw failures[0];

  // What no pointer names anymore would only grow the cache, a hidden file being another build's download.
  const stale = (await readdir(cache)).filter((oid) => !named.has(oid) && !oid.startsWith("."));

  await inParallel(stale, (oid) => rm(join(cache, oid), { force: true }));

  return pointers.length;
}
