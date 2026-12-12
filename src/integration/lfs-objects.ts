/**
 * Git LFS objects, fetched before anything reads the project.
 *
 * A host that clones without LFS leaves pointer files where the media should
 * be, and the image pipeline then fails on a "corrupt" image far from the
 * cause. Fetching here makes every host build the same site: a public
 * repository needs nothing, a private one a read-only token, and a checkout
 * that already has its objects costs one scan of the files LFS tracks.
 * `.lfsconfig` is honored as a checkout honors it.
 */
import { globSync, readFileSync, statSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, relative } from "pathe";
import type { CmsConfig } from "@/integration/types";
import {
  configuredRemote,
  githubLfs,
  gitlabLfs,
  LFS_TOKEN_ENV,
  LfsClient,
  lfsMatcher,
  MAX_POINTER_SIZE,
  parseLfsConfig,
  parsePointer,
  type LfsConfig,
  type LfsObject,
  type LfsRemote,
} from "@/server/lfs";
import { inParallel } from "@/server/parallel";
import { found } from "@/server/storage/types";
import { GITLAB_CLOUD, parseRepo } from "@/shared/repo";
import { errorMessage } from "@/shared/errors";

/** The repository the site is built from, as the configured backend names it. */
function hostRemote(config: CmsConfig, token?: string): LfsRemote | null {
  const storage = config.storage;

  if (storage?.type === "github") {
    const { owner, repo } = parseRepo(storage.repo);

    return githubLfs(owner, repo, token);
  }

  if (storage?.type === "gitlab") {
    return gitlabLfs(storage.instanceUrl ?? GITLAB_CLOUD, storage.project, token);
  }

  return null;
}

/** The LFS servers objects move through, which `.lfsconfig` also names for local storage. */
function lfsRemote(config: CmsConfig, lfsConfig: LfsConfig, token?: string): LfsRemote | null {
  const host = hostRemote(config, token) ?? (lfsConfig.url ? { url: lfsConfig.url } : null);

  return host && configuredRemote(host, lfsConfig);
}

/** A file at the root of the project, empty where there is none. */
const readRootFile = async (rootDir: string, name: string): Promise<string> =>
  (await found(readFile(join(rootDir, name), "utf8"))) ?? "";

/** Every pointer file below `rootDir` on a path `tracked` and `fetches` both take, with the object it names. */
function findPointers(
  rootDir: string,
  tracked: (path: string) => boolean,
  fetches: (path: string) => boolean,
): { path: string; object: LfsObject }[] {
  // Hidden directories hold no site content and `node_modules` none of the project's.
  return globSync("**/*", {
    cwd: rootDir,
    withFileTypes: true,
    exclude: (entry) => entry.name === "node_modules" || entry.name.startsWith("."),
  }).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    const repoPath = relative(rootDir, path);
    const candidate =
      entry.isFile() &&
      tracked(repoPath) &&
      fetches(repoPath) &&
      statSync(path).size < MAX_POINTER_SIZE;
    const object = candidate ? parsePointer(readFileSync(path, "utf8")) : null;

    return object ? [{ path, object }] : [];
  });
}

const guidance = (count: number, reason: string): string =>
  `astronaut-cms: ${count} files are Git LFS pointers whose objects could not be fetched (${reason}). ` +
  "Have the host fetch them (Vercel: Settings › Git › Git Large File Storage, Netlify: the GIT_LFS_ENABLED environment variable, " +
  "GitHub Actions: `lfs: true` on actions/checkout, locally: `git lfs pull`), " +
  `or set ${LFS_TOKEN_ENV} to a token that reads the repository (GitHub: a fine-grained token with Contents read, GitLab: a project access token with read_repository).`;

/**
 * Replaces every pointer file with its object, written beside it and moved into
 * place once complete. Answers how many files it replaced, and how many it left
 * as pointers where `lfs.skipdownloaderrors` lets a failed download pass.
 */
export async function fetchLfsObjects(
  rootDir: string,
  config: CmsConfig,
): Promise<{ fetched: number; skipped: number }> {
  const tracked = lfsMatcher(await readRootFile(rootDir, ".gitattributes"));

  // Without a rule routing anything through LFS, there is nothing to walk the project for.
  if (!tracked) return { fetched: 0, skipped: 0 };

  const lfsConfig = parseLfsConfig(await readRootFile(rootDir, ".lfsconfig"), process.env);
  const pointers = findPointers(rootDir, tracked, lfsConfig.fetches);

  if (pointers.length === 0) return { fetched: 0, skipped: 0 };

  const remote = lfsRemote(config, lfsConfig, process.env[LFS_TOKEN_ENV]);

  if (!remote) {
    throw new Error(guidance(pointers.length, "local storage names no remote repository"));
  }

  const lfs = new LfsClient(remote);
  // Awaited by every pointer, so a failed batch fails each of them.
  const downloads = lfs.downloads(pointers.map(({ object }) => object));
  const failures: unknown[] = [];

  await inParallel(pointers, async ({ path, object }) => {
    const partial = `${path}.lfs-partial`;

    try {
      const download = (await downloads)(object);

      await writeFile(partial, await lfs.open(download));
      await rename(partial, path);
    } catch (error) {
      failures.push(error);
    } finally {
      await rm(partial, { force: true });
    }
  });

  const [failure] = failures;

  if (failures.length > 0 && !lfsConfig.skipDownloadErrors) {
    throw new Error(guidance(failures.length, errorMessage(failure, "unknown error")), {
      cause: failure,
    });
  }

  return { fetched: pointers.length - failures.length, skipped: failures.length };
}
