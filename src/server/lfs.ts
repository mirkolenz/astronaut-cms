/**
 * Git LFS, as the CMS needs it: reading and writing pointer files, deciding from
 * `.gitattributes` which paths are tracked, reading `.lfsconfig`, and moving
 * objects through the batch API with the basic transfer
 * (https://github.com/git-lfs/git-lfs/tree/main/docs/api).
 *
 * Runtime-neutral, over `fetch` and web streams, so the same client serves a
 * Workers request, a Node request and the build.
 */
import picomatch from "picomatch/posix.js";
import { z } from "zod";
import { ApiError } from "@/server/errors";
import { parseGitConfig } from "@/server/git-config";
import { chunked } from "@/server/parallel";
import { describe } from "@/server/storage/api";
import { basicAuthorization, withLength } from "@/shared/http";
import { joinUrl } from "@/shared/url";

/** A read-only token the build fetches LFS objects of a private repository with. */
export const LFS_TOKEN_ENV = "ASTRONAUT_CMS_LFS_TOKEN";

const POINTER_VERSION = "https://git-lfs.github.com/spec/v1";

/** The spec keeps every pointer file below this size, so nothing larger is read as one. */
export const MAX_POINTER_SIZE = 1024;

/** Objects one batch request names, the reference server's own limit. */
const BATCH_SIZE = 100;

const LFS_JSON = {
  accept: "application/vnd.git-lfs+json",
  "content-type": "application/vnd.git-lfs+json",
};

/** An object as a pointer names it: the SHA-256 of its bytes and their count. */
export interface LfsObject {
  oid: string;
  size: number;
}

/** The object a pointer file names, or null when the text is no pointer. */
export function parsePointer(text: string): LfsObject | null {
  if (text.length >= MAX_POINTER_SIZE || !text.startsWith(`version ${POINTER_VERSION}\n`)) {
    return null;
  }

  const fields = new Map(
    text
      .trimEnd()
      .split("\n")
      .map((line) => {
        const space = line.indexOf(" ");

        return [line.slice(0, space), line.slice(space + 1)];
      }),
  );
  const oid = fields.get("oid");
  const size = fields.get("size");

  if (!oid?.startsWith("sha256:") || !size || !/^\d+$/.test(size)) return null;

  const hash = oid.slice("sha256:".length);

  return /^[0-9a-f]{64}$/.test(hash) ? { oid: hash, size: Number(size) } : null;
}

/** The pointer file committed in place of an object, byte for byte as `git lfs` writes it. */
export const formatPointer = ({ oid, size }: LfsObject): string =>
  `version ${POINTER_VERSION}\noid sha256:${oid}\nsize ${size}\n`;

/**
 * Whether `.gitattributes` routes a repository path through LFS, decided as git
 * decides it: a pattern without a slash matches a name at any depth, one with a
 * slash is anchored at the root, a directory pattern matches no file, and the
 * last line that mentions `filter` wins. Null when no line routes anything
 * through LFS, so a caller can skip the paths altogether.
 */
export function lfsMatcher(gitattributes: string): ((path: string) => boolean) | null {
  const rules = gitattributes.split("\n").flatMap((line) => {
    const [pattern, ...attributes] = line.trim().split(/\s+/);

    if (
      !pattern ||
      pattern.startsWith("#") ||
      pattern.startsWith("[attr]") ||
      pattern.endsWith("/")
    ) {
      return [];
    }

    const filter = attributes.findLast(
      (attribute) =>
        attribute === "filter" ||
        attribute === "-filter" ||
        attribute === "!filter" ||
        attribute.startsWith("filter="),
    );

    if (filter === undefined) return [];

    return [{ isMatch: gitPattern(pattern), lfs: filter === "filter=lfs" }];
  });

  if (!rules.some((rule) => rule.lfs)) return null;

  return (path) => rules.findLast((rule) => rule.isMatch(path))?.lfs ?? false;
}

/** A git wildmatch pattern: one with a slash anywhere is anchored at the root, a bare name matches at any depth. */
function gitPattern(pattern: string): (path: string) => boolean {
  return picomatch(pattern.startsWith("/") ? pattern.slice(1) : pattern, {
    dot: true,
    basename: !pattern.includes("/"),
  });
}

/** A gitignore(5) pattern, which also matches every path below a directory it matches. */
function gitignorePattern(pattern: string): (path: string) => boolean {
  const anchored = pattern.startsWith("/") ? pattern.slice(1) : pattern;
  const glob = pattern.includes("/") ? anchored : `**/${pattern}`;

  return picomatch([glob, `${glob}/**`], { dot: true });
}

/**
 * The settings of `.lfsconfig` that bear on the CMS. Of the few keys git-lfs
 * reads from that file at all, the others only concern a local `git push`.
 */
export interface LfsConfig {
  /** `lfs.url`, else `remote.origin.lfsurl`: the server objects download from. */
  url?: string;
  /** `lfs.pushurl`: the server objects upload to, `url` where unset. */
  pushUrl?: string;
  /** `lfs.fetchinclude` and `lfs.fetchexclude`: whether a checkout fetches the object of a path. */
  fetches: (path: string) => boolean;
  /** `lfs.skipdownloaderrors`: whether a checkout keeps a pointer whose object fails to download. */
  skipDownloadErrors: boolean;
}

/** A boolean as git-lfs reads it, which takes a bare key as unset. */
const isTruthy = (value?: string): boolean =>
  ["true", "1", "on", "yes", "t"].includes(value?.toLowerCase() ?? "");

/** A comma-separated list of paths, each stripped of one trailing slash as git-lfs does. */
const pathList = (value = ""): ((path: string) => boolean)[] =>
  value
    .split(",")
    .map((part) => part.trim().replace(/[/\\]$/, ""))
    .filter(Boolean)
    .map(gitignorePattern);

/**
 * The settings of a `.lfsconfig`, with `env` overriding them as it overrides
 * git-lfs. The servers must be HTTP URLs, since the CMS reaches no other.
 */
export function parseLfsConfig(
  text: string,
  env: Record<string, string | undefined> = {},
): LfsConfig {
  const values = parseGitConfig(text);
  const get = (key: string): string | undefined => values.get(key) ?? undefined;
  const server = (key: string): string | undefined => {
    const url = get(key);
    const protocol = url && URL.parse(url)?.protocol;

    if (url && protocol !== "https:" && protocol !== "http:") {
      throw new Error(`.lfsconfig sets ${key} to "${url}", which is not an HTTP URL.`);
    }

    return url;
  };
  const include = pathList(get("lfs.fetchinclude"));
  const exclude = pathList(get("lfs.fetchexclude"));

  return {
    url: server("lfs.url") ?? server("remote.origin.lfsurl"),
    pushUrl: server("lfs.pushurl"),
    fetches: (path) =>
      (include.length === 0 || include.some((isMatch) => isMatch(path))) &&
      !exclude.some((isMatch) => isMatch(path)),
    skipDownloadErrors:
      isTruthy(env.GIT_LFS_SKIP_DOWNLOAD_ERRORS) || isTruthy(get("lfs.skipdownloaderrors")),
  };
}

/** Where a repository's objects live, and the credential that reaches them. */
export interface LfsRemote {
  /** The LFS server objects download from, and upload to where `pushUrl` is unset. */
  url: string;
  /** The LFS server objects upload to. */
  pushUrl?: string;
  /** The git host's credential, sent to its own origin alone. Absent for an anonymous read. */
  credential?: { origin: string; authorization: string };
}

/** A git host's server, `<repository>.git/info/lfs`. */
const lfsServer = (url: string, authorization?: string): LfsRemote => ({
  url,
  ...(authorization && { credential: { origin: new URL(url).origin, authorization } }),
});

export const githubLfs = (owner: string, repo: string, token?: string): LfsRemote =>
  lfsServer(
    `https://github.com/${owner}/${repo}.git/info/lfs`,
    token && basicAuthorization("x-access-token", token),
  );

/** GitLab ignores the user name of a token, `oauth2` is the one its docs use. */
export const gitlabLfs = (instanceUrl: string, project: string, token?: string): LfsRemote =>
  lfsServer(
    joinUrl(instanceUrl, `${project}.git/info/lfs`),
    token && basicAuthorization("oauth2", token),
  );

/**
 * `remote` with the servers `.lfsconfig` names in its place, chosen as git-lfs
 * chooses: an upload goes to `lfs.pushurl`, then to `lfs.url`. The credential
 * stays with the git host, so a server elsewhere is reached anonymously.
 */
export const configuredRemote = (remote: LfsRemote, { url, pushUrl }: LfsConfig): LfsRemote => ({
  ...remote,
  url: url ?? remote.url,
  pushUrl,
});

const actionSchema = z.object({
  href: z.string(),
  header: z.record(z.string(), z.string()).optional(),
});

export type LfsAction = z.infer<typeof actionSchema>;

const batchSchema = z.object({
  objects: z.array(
    z.object({
      oid: z.string(),
      actions: z
        .object({
          upload: actionSchema.optional(),
          verify: actionSchema.optional(),
          download: actionSchema.optional(),
        })
        .optional(),
      error: z.object({ code: z.number(), message: z.string() }).optional(),
    }),
  ),
});

type BatchObject = z.infer<typeof batchSchema>["objects"][number];

/** A failed LFS call, with the status every caller branches on. */
async function ensureOk(response: Response, what: string): Promise<Response> {
  if (response.ok) return response;

  throw new ApiError(response.status, `Git LFS ${what}: ${await describe(response)}`);
}

/** A call made for its effect, whose answer is checked and then discarded. */
async function send(href: string, init: RequestInit, what: string): Promise<void> {
  await (await ensureOk(await fetch(href, init), what)).body?.cancel();
}

/** One repository's LFS server, through the batch API and the basic transfer. */
export class LfsClient {
  private readonly remote: LfsRemote;

  constructor(remote: LfsRemote) {
    this.remote = remote;
  }

  /**
   * Stores `body` as `object` unless the server has it already. The server
   * holds the bytes to the object's size, and verifies them where it can.
   */
  async upload(object: LfsObject, body: ReadableStream<Uint8Array>): Promise<void> {
    const [entry] = await this.batch("upload", [object]);
    const { upload, verify } = actionsOf(entry);

    if (!upload) {
      await body.cancel();

      return;
    }

    const sized = withLength(body, object.size);
    // `duplex` is what Node requires of a streamed body, which `RequestInit` does not list yet.
    const init = {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", ...sized.headers, ...upload.header },
      body: sized.body,
      duplex: "half",
    };

    await send(upload.href, init, "upload");

    if (verify) {
      await send(
        verify.href,
        {
          method: "POST",
          headers: { ...LFS_JSON, ...this.authorizationFor(verify.href), ...verify.header },
          body: JSON.stringify(object),
        },
        "verification",
      );
    }
  }

  /**
   * Asks where `objects` download from in batches, each named once however
   * often it is given. Answers a lookup of an object's download, which throws
   * where the server refused that object alone.
   */
  async downloads(objects: readonly LfsObject[]): Promise<(object: LfsObject) => LfsAction> {
    const unique = [...new Map(objects.map((object) => [object.oid, object])).values()];
    const batches = await Promise.all(
      chunked(unique, BATCH_SIZE).map((batch) => this.batch("download", batch)),
    );
    const entries = new Map(batches.flat().map((entry) => [entry.oid, entry]));

    return (object) => downloadOf(entries.get(object.oid));
  }

  async download(object: LfsObject): Promise<LfsAction> {
    return downloadOf((await this.batch("download", [object]))[0]);
  }

  /**
   * How a route answers with `object`: a redirect to its download where that
   * needs no header, as a presigned URL does, and its bytes relayed otherwise.
   */
  async serve(
    object: LfsObject,
  ): Promise<{ redirect: string } | { body: ReadableStream<Uint8Array> }> {
    const action = await this.download(object);

    return Object.keys(action.header ?? {}).length > 0
      ? { body: await this.open(action) }
      : { redirect: action.href };
  }

  /** The bytes a download action leads to, as they stream. */
  async open({ href, header }: LfsAction): Promise<ReadableStream<Uint8Array>> {
    const response = await ensureOk(await fetch(href, { headers: header }), "download");

    if (!response.body) throw new ApiError(502, "Git LFS answered a download without a body.");

    return response.body;
  }

  private async batch(
    operation: "upload" | "download",
    objects: readonly LfsObject[],
  ): Promise<BatchObject[]> {
    const server = (operation === "upload" && this.remote.pushUrl) || this.remote.url;
    const response = await fetch(joinUrl(server, "objects/batch"), {
      method: "POST",
      headers: { ...LFS_JSON, ...this.authorizationFor(server) },
      body: JSON.stringify({
        operation,
        transfers: ["basic"],
        objects: objects.map(({ oid, size }) => ({ oid, size })),
        hash_algo: "sha256",
      }),
    });

    return batchSchema.parse(await (await ensureOk(response, "batch")).json()).objects;
  }

  /** The git host's credential, for its own origin only, never for a storage URL it hands out. */
  private authorizationFor(href: string): Record<string, string> {
    const { credential } = this.remote;

    return credential && new URL(href).origin === credential.origin
      ? { authorization: credential.authorization }
      : {};
  }
}

/** Where an object of a batch answer downloads from. */
function downloadOf(entry: BatchObject | undefined): LfsAction {
  const { download } = actionsOf(entry);

  if (!download) throw new ApiError(404, `Git LFS object ${entry?.oid} is missing.`);

  return download;
}

/** The actions an object of a batch answer carries, its refusal raised as one. */
function actionsOf(entry: BatchObject | undefined): NonNullable<BatchObject["actions"]> {
  if (!entry) throw new ApiError(502, "Git LFS answered a batch without its object.");

  if (entry.error) throw new ApiError(entry.error.code, `Git LFS: ${entry.error.message}`);

  return entry.actions ?? {};
}
