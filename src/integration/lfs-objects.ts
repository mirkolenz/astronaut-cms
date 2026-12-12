/**
 * Git LFS objects, fetched before anything reads the project.
 *
 * A host that clones without LFS leaves pointer files where the media should
 * be, and the image pipeline then fails on a "corrupt" image far from the
 * cause. Fetching here makes every host build the same site: a public
 * repository needs nothing, a private one a read-only token, and a checkout
 * that already has its objects costs one scan of the files LFS tracks.
 * `.lfsconfig` is not read: its servers are ones anybody who can push gets to
 * point the build at, and its fetch filters are `CmsConfig.lfs`.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "pathe";
import picomatch from "picomatch/posix.js";
import { globFiles } from "@/integration/glob-files";
import { resolveServerStorage } from "@/integration/resolve-config";
import type { ParsedCmsConfig } from "@/integration/config-schema";
import type { ServerStorageConfig } from "@/integration/types";
import {
  githubLfs,
  gitlabLfs,
  LFS_TOKEN_ENV,
  LfsClient,
  lfsMatcher,
  MAX_POINTER_SIZE,
  parsePointer,
  WILDMATCH,
  type LfsObject,
  type LfsRemote,
} from "@/server/lfs";
import { inParallel } from "@/server/parallel";
import { writeAtomic } from "@/server/storage/files";
import { found } from "@/server/storage/types";
import { unreachable } from "@/shared/unreachable";
import { errorMessage } from "@/shared/errors";

/** The LFS server of the repository the site is built from, as the configured backend names it. */
function lfsRemote(storage: ServerStorageConfig, token?: string): LfsRemote | null {
  switch (storage.type) {
    case "github":
      return githubLfs(storage.owner, storage.repo, token);
    case "gitlab":
      return gitlabLfs(storage.instanceUrl, storage.project, token);
    case "local":
      return null;
    default:
      return unreachable(storage, "Unknown storage type");
  }
}

/** A gitignore(5) pattern, which also matches every path below a directory it matches. */
function gitignorePattern(pattern: string): (path: string) => boolean {
  const trimmed = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const anchored = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  const glob = trimmed.includes("/") ? anchored : `**/${trimmed}`;

  return picomatch([glob, `${glob}/**`], WILDMATCH);
}

/** Whether a build fetches the object of a path, as `include` and `exclude` decide. */
function fetchFilter({
  include = [],
  exclude = [],
}: ParsedCmsConfig["lfs"]): (path: string) => boolean {
  const included = include.map(gitignorePattern);
  const excluded = exclude.map(gitignorePattern);

  return (path) =>
    (included.length === 0 || included.some((isMatch) => isMatch(path))) &&
    !excluded.some((isMatch) => isMatch(path));
}

/** Every pointer file below `rootDir`, outside `outDir`, on a path `tracked` and `fetches` both take, with the object it names. */
function findPointers(
  rootDir: string,
  outDir: string,
  tracked: (path: string) => boolean,
  fetches: (path: string) => boolean,
): { path: string; object: LfsObject }[] {
  // Hidden directories hold no site content, `node_modules` none of the project's,
  // and the build output only copies of it.
  const files = globFiles(
    rootDir,
    "**/*",
    (entry) =>
      entry.name === "node_modules" ||
      entry.name.startsWith(".") ||
      join(entry.parentPath, entry.name) === outDir,
  );

  return files.flatMap((path) => {
    const repoPath = relative(rootDir, path);
    const candidate =
      tracked(repoPath) && fetches(repoPath) && statSync(path).size < MAX_POINTER_SIZE;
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
 * as pointers where `lfs.skipDownloadErrors` lets a failed download pass.
 * `token` reads the repository where it is private.
 */
export async function fetchLfsObjects(
  rootDir: string,
  outDir: string,
  config: ParsedCmsConfig,
  token: string | undefined,
): Promise<{ fetched: number; skipped: number }> {
  const tracked = lfsMatcher(
    (await found(readFile(join(rootDir, ".gitattributes"), "utf8"))) ?? "",
  );

  // Without a rule routing anything through LFS, there is nothing to walk the project for.
  if (!tracked) return { fetched: 0, skipped: 0 };

  const pointers = findPointers(rootDir, outDir, tracked, fetchFilter(config.lfs));

  if (pointers.length === 0) return { fetched: 0, skipped: 0 };

  const remote = lfsRemote(resolveServerStorage(config, rootDir), token);

  if (!remote) {
    throw new Error(guidance(pointers.length, "local storage names no remote repository"));
  }

  const lfs = new LfsClient(remote);
  // Awaited by every pointer, so a failed batch fails each of them.
  const downloads = lfs.downloads(pointers.map(({ object }) => object));
  const failures: unknown[] = [];

  await inParallel(pointers, async ({ path, object }) => {
    try {
      const download = (await downloads)(object);
      const hash = createHash("sha256");
      let size = 0;
      const verified = (await lfs.open(download)).pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            hash.update(chunk);
            size += chunk.byteLength;
            controller.enqueue(chunk);
          },
          // The pointer names the bytes, so a download that is not them is refused rather than built.
          flush() {
            if (size !== object.size || hash.digest("hex") !== object.oid) {
              throw new Error(
                `The Git LFS object of ${relative(rootDir, path)} does not match its pointer.`,
              );
            }
          },
        }),
      );

      await writeAtomic(path, verified);
    } catch (error) {
      failures.push(error);
    }
  });

  const [failure] = failures;

  if (failures.length > 0 && !config.lfs.skipDownloadErrors) {
    throw new Error(guidance(failures.length, errorMessage(failure, "unknown error")), {
      cause: failure,
    });
  }

  return { fetched: pointers.length - failures.length, skipped: failures.length };
}
