/**
 * Git LFS, as the CMS needs it: reading and writing pointer files, deciding from
 * `.gitattributes` which paths are tracked, and moving objects through the
 * batch API with the basic transfer
 * (https://github.com/git-lfs/git-lfs/tree/main/docs/api).
 *
 * Runtime-neutral, over `fetch` and web streams, so the same client serves a
 * Workers request, a Node request and the build.
 */
import picomatch from "picomatch/posix.js";
import { z } from "astro/zod";
import { ApiError, ensureOk, HttpError } from "@/server/errors";
import { chunked } from "@/server/parallel";
import { fetchRange, type RelayedBytes } from "@/server/ranges";
import { upstreamFetch } from "@/server/upstream";
import { basicAuthorization, withLength, type ByteRange } from "@/shared/http";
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

/** An object id: the SHA-256 of its bytes, in lowercase hex. */
export const OID = /^[0-9a-f]{64}$/;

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
  const length = Number(size);

  return OID.test(hash) && Number.isSafeInteger(length) ? { oid: hash, size: length } : null;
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
    const text = line.trim();

    if (!text || text.startsWith("#")) return [];

    const quoted = text.startsWith('"');
    const end = quoted ? text.indexOf('"', 1) : text.search(/[ \t]/);

    if (quoted && end < 0) throw new HttpError("Unclosed quote in .gitattributes.", "invalid");
    if (end < 0) return [];

    const pattern = text.slice(quoted ? 1 : 0, end);
    const attributes = text
      .slice(end + 1)
      .trim()
      .split(/[ \t]+/);
    const filter = attributes.findLast(
      (attribute) =>
        attribute === "filter" ||
        attribute === "-filter" ||
        attribute === "!filter" ||
        attribute.startsWith("filter="),
    );

    if (filter === undefined) return [];

    if (quoted && pattern.includes("\\")) {
      throw new HttpError(
        "Escapes in quoted .gitattributes filter patterns are unsupported. Use literal characters.",
        "invalid",
      );
    }

    if (!pattern || pattern.endsWith("/")) return [];

    if (text.startsWith("[attr]")) {
      throw new HttpError(
        `.gitattributes macro ${pattern} sets filter. Put the filter directly on each file pattern.`,
        "invalid",
      );
    }

    return [{ isMatch: gitPattern(pattern), lfs: filter === "filter=lfs" }];
  });

  if (!rules.some((rule) => rule.lfs)) return null;

  return (path) => rules.findLast((rule) => rule.isMatch(path))?.lfs ?? false;
}

/** Picomatch reduced to git's wildmatch, which knows no braces, extglobs or leading `!`. */
const WILDMATCH = { dot: true, nobrace: true, noextglob: true, nonegate: true };

/**
 * A git wildmatch pattern: one with a slash before its end is anchored at the
 * root, any other matches a name at any depth. With `subtree`, as gitignore(5)
 * reads it, it also matches every path below a directory it matches.
 */
export function gitPattern(pattern: string, subtree = false): (path: string) => boolean {
  const name = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const anchored = name.startsWith("/") ? name.slice(1) : name;
  const glob = name.includes("/") ? anchored : `**/${name}`;

  return picomatch(subtree ? [glob, `${glob}/**`] : glob, WILDMATCH);
}

/** Where a repository's objects live, and the credential that reaches them. */
export interface LfsRemote {
  /** The LFS server objects download from and upload to. */
  url: string;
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

const actionSchema = z.object({
  href: z.string(),
  header: z.record(z.string(), z.string()).optional(),
});

type LfsAction = z.infer<typeof actionSchema>;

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

/** A call made for its effect, whose answer is checked and then discarded. */
async function send(href: string, init: RequestInit, what: string, upload = false): Promise<void> {
  const response = await upstreamFetch(href, init, { slow: upload });

  await (await ensureOk(response, `Git LFS ${what}`)).body?.cancel();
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
    const entries = await this.batch("upload", [object]);
    const entry = entries.find(({ oid }) => oid === object.oid);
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

    await send(upload.href, init, "upload", true);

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
    return (await this.downloads([object]))(object);
  }

  /**
   * How a route answers with `object`: its download URL where that needs no
   * header, as a presigned URL does, and its bytes otherwise, relayed with the
   * range asked for.
   */
  async serve(object: LfsObject, range?: ByteRange): Promise<{ download: string } | RelayedBytes> {
    const { href, header } = await this.download(object);

    if (Object.keys(header ?? {}).length === 0) return { download: href };

    const { body, partial } = await fetchRange(
      (forwarded) => upstreamFetch(href, { headers: { ...header, ...forwarded } }),
      range,
    );

    return { body, partial };
  }

  /** The bytes a download action leads to, as they stream. */
  async open({ href, header }: LfsAction): Promise<ReadableStream<Uint8Array>> {
    const response = await ensureOk(
      await upstreamFetch(href, { headers: header }),
      "Git LFS download",
    );

    if (!response.body) throw new ApiError(502, "Git LFS answered a download without a body.");

    return response.body;
  }

  private async batch(
    operation: "upload" | "download",
    objects: readonly LfsObject[],
  ): Promise<BatchObject[]> {
    const { url } = this.remote;
    const response = await upstreamFetch(joinUrl(url, "objects/batch"), {
      method: "POST",
      headers: { ...LFS_JSON, ...this.authorizationFor(url) },
      body: JSON.stringify({
        operation,
        transfers: ["basic"],
        objects: objects.map(({ oid, size }) => ({ oid, size })),
        hash_algo: "sha256",
      }),
    });

    return batchSchema.parse(await (await ensureOk(response, "Git LFS batch")).json()).objects;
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
