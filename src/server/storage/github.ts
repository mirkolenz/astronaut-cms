import { basename, dirname } from "pathe";
import { z } from "astro/zod";
import type { ChangeKind, CommitCheck, FileChange, MediaFile, ReviewFile } from "@/shared/types";
import {
  BranchedStorage,
  changedAfterReview,
  incompleteComparison,
  type Heads,
  compareReviewTrees,
  MAX_REVIEW_BYTES,
  fromBase64,
  type BatchedBlob,
  type DraftComparison,
  type Revision,
  type BranchOptions,
  type CommitOptions,
  type FileWrite,
  type ReviewObject,
  type StorageOptions,
  type TreeFile,
  PUBLISH_TITLE,
} from "@/server/storage/base";
import { touchedByWrites, type Touched } from "@/server/storage/authorship";
import type { MediaContent, Precondition, VersionedContent } from "@/server/storage/types";
import {
  MergeConflictError,
  StaleWriteError,
  found,
  getErrorStatus,
  failedPrecondition,
  satisfies,
  versioned,
} from "@/server/storage/types";
import { ApiClient, Base64Content } from "@/server/storage/api";
import { blobSha } from "@/server/digest";
import { lfsRemote, MAX_POINTER_SIZE, parsePointer, type LfsRemote } from "@/server/lfs";
import { BoundedCache } from "@/shared/coalesce";
import { memoized } from "@/shared/memo";
import { HttpError } from "@/server/errors";
import { projectPath } from "@/shared/paths";
import { chunked, inParallel } from "@/shared/parallel";
import { DETAIL_BATCH } from "@/shared/operations";
import { encodeKeyPath } from "@/shared/media";
import type { ByteRange } from "@/shared/http";

const GITHUB_API = "https://api.github.com";

export const GITHUB_API_VERSION = "2026-03-10";

interface GitHubConfig extends BranchOptions {
  owner: string;
  repo: string;
  branch: string;
}

/** The GitHub API as the CMS addresses it, with the caller's token attached. */
export function githubClient(token: string): ApiClient {
  return new ApiClient(
    GITHUB_API,
    {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
      // Required by the API, and a browser's own is accepted too.
      "user-agent": "astronaut-cms",
    },
    `${GITHUB_API}/graphql`,
  );
}

/** One entry of a commit's tree, a blob by its hash or its content. A null `sha` deletes the path. */
interface TreeEntry {
  path: string;
  mode: string;
  type: "blob";
  sha?: string | null;
  content?: string;
}

const treeEntry = (path: string, blob: Pick<TreeEntry, "sha" | "content">): TreeEntry => ({
  path,
  mode: "100644",
  type: "blob",
  ...blob,
});

/** What a commit requires of one path. */
interface PathPrecondition {
  path: string;
  precondition: Precondition;
}

const FILE_STATUS: Record<string, ChangeKind> = {
  added: "added",
  removed: "deleted",
  renamed: "renamed",
  copied: "added",
};

// A skipped run says nothing about the preview, so it has no state.
const CONCLUSION_STATE: Record<string, CommitCheck["state"]> = {
  success: "success",
  neutral: "success",
  failure: "failure",
  cancelled: "failure",
  timed_out: "failure",
  action_required: "failure",
  stale: "failure",
};

const combinedStatus = z.object({
  statuses: z.array(
    z.object({
      context: z.string(),
      state: z.enum(["pending", "success", "failure", "error"]),
      target_url: z.string().nullable(),
    }),
  ),
});

const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      details_url: z.string().nullable(),
    }),
  ),
});

const gitObject = z.object({ sha: z.string().min(1) });
const changedFile = z.object({
  filename: z.string(),
  status: z.string(),
  previous_filename: z.string().optional(),
});

const comparisonSchema = z.object({
  behind_by: z.int().nonnegative(),
  merge_base_commit: gitObject,
  files: z.array(changedFile).optional(),
  total_commits: z.int().nonnegative().optional(),
  commits: z.array(z.object({ commit: z.object({ message: z.string() }) })).optional(),
});

const treeListing = z.object({
  tree: z.array(
    gitObject.extend({
      type: z.string(),
      path: z.string(),
      mode: z.string(),
      size: z.number().optional(),
    }),
  ),
  truncated: z.boolean().optional(),
});

type TreeListing = z.infer<typeof treeListing>;
type TreeObject = TreeListing["tree"][number];

/** Tree listings by commit or tree. */
const listings = new BoundedCache<TreeListing | undefined>(8);

/** A blob as a query selects it, `text` being null for a binary file. */
const blobObject = z.object({
  oid: z.string().optional(),
  text: z.string().nullish(),
  byteSize: z.number().optional(),
});

const COMMIT_FIELDS =
  "... on Commit { oid message committedDate tree { oid } parents(first: 2) { nodes { oid } } }";

const commitObject = z
  .object({
    oid: z.string(),
    message: z.string(),
    committedDate: z.string(),
    tree: z.object({ oid: z.string() }),
    parents: z.object({ nodes: z.array(z.object({ oid: z.string() })) }),
  })
  .transform(({ oid, message, committedDate, tree, parents }) => ({
    sha: oid,
    message,
    date: Date.parse(committedDate),
    tree: tree.oid,
    parents: parents.nodes.map((parent) => parent.oid),
  }));
type GitHubCommit = z.infer<typeof commitObject>;

/** The compare API lists at most this many files, and stops there without saying so. */
const COMPARE_FILE_LIMIT = 300;

/** How often a commit is rebuilt on a draft branch that moved while it was being made. */
const COMMIT_ATTEMPTS = 3;

const repoFile = gitObject.extend({
  type: z.string(),
  content: z.string().optional(),
  encoding: z.string().optional(),
  download_url: z.string().nullish(),
  size: z.number().optional(),
});

const repository = z.object({ id: z.int() });
const pullNumber = z.object({ number: z.int().positive() });
const openPull = pullNumber.extend({
  head: z.object({ ref: z.string(), repo: repository.nullable() }),
  base: z.object({ ref: z.string(), repo: repository }),
});
const closedPull = z.object({ merged_at: z.string().nullable(), head: gitObject });

export class GitHubStorage extends BranchedStorage<GitHubCommit> {
  private readonly config: GitHubConfig;
  private readonly api: ApiClient;
  protected readonly lfsRemote: LfsRemote;
  /** The listings this request reads by ref, path and depth. */
  private readonly treeListings = new Map<string, Promise<TreeListing | undefined>>();
  /** The symlinks the listings found, which only the contents API follows. */
  private readonly symlinks = new Set<string>();

  constructor(config: GitHubConfig, options: StorageOptions, token: string) {
    super(options, config);
    this.config = config;
    this.api = githubClient(token);
    this.lfsRemote = lfsRemote({ ...config, type: "github" }, token);
  }

  /** The `repos/owner/repo` prefix every call repeats. */
  private get repo(): string {
    return `repos/${this.config.owner}/${this.config.repo}`;
  }

  protected get defaultBranch(): string {
    return this.config.branch;
  }

  private async tree(
    path: string,
    ref: string,
    recursive: boolean,
    complete = false,
  ): Promise<TreeObject[]> {
    const listing = await memoized(this.treeListings, `${ref}:${path}:${recursive}`, () =>
      this.acrossRequests(listings, [ref], `${recursive}:${path}`, async () => {
        const read = await found(
          this.api.json(treeListing, {
            path: `${this.repo}/git/trees/${encodeKeyPath(ref)}${path ? `:${encodeKeyPath(path)}` : ""}`,
            // Any value asks for the recursive tree, so the parameter is left out without it.
            ...(recursive && { query: { recursive: 1 } }),
          }),
        );

        // A truncated listing is read again in parts, so its objects are not held.
        if (read?.truncated) return { truncated: true, tree: [] };

        return read;
      }),
    );

    if (!listing && complete) throw incompleteComparison();

    if (listing?.truncated) {
      if (recursive) return this.walkSubtrees(path, ref, complete);

      throw new Error(`GitHub returned an incomplete tree of "${path}".`);
    }

    return listing?.tree ?? [];
  }

  /** GitHub caps recursive trees, so a large one is read a subtree at a time. */
  private async walkSubtrees(path: string, ref: string, complete: boolean): Promise<TreeObject[]> {
    const objects: TreeObject[] = [];
    const pending = [{ path, ref, parent: "" }];

    while (pending.length) {
      const current = pending.pop()!;

      for (const object of await this.tree(current.path, current.ref, false, complete)) {
        const path = `${current.parent}${object.path}`;

        if (object.type === "tree") pending.push({ path: "", ref: object.sha, parent: `${path}/` });
        else objects.push({ ...object, path });
      }
    }

    return objects;
  }

  /** The tree at `ref:path`, which names a subtree directly, so only the roots asked for are listed. */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    return (await this.tree(path, ref, recursive))
      .filter((item) => item.type === "blob")
      .map((item) => {
        const file = { path: path ? `${path}/${item.path}` : item.path, size: item.size };

        // A symlink's blob holds its target's path, so it names no version of the contents.
        if (item.mode !== "120000") return { ...file, version: item.sha };

        this.symlinks.add(file.path);

        return file;
      });
  }

  /** The `object` media type raises the 1 MB ceiling to 100 MB and guarantees an object, not a directory array. */
  private async getRepoObject(path: string, ref?: string): Promise<z.infer<typeof repoFile>> {
    return this.api.json(repoFile, {
      path: `${this.repo}/contents/${encodeKeyPath(path)}`,
      query: { ref: ref ?? (await this.readRef()) },
      accept: "application/vnd.github.object+json",
    });
  }

  private async getRepoFile(path: string, ref?: string): Promise<z.infer<typeof repoFile>> {
    const file = await this.getRepoObject(path, ref);

    if (file.type !== "file") throw new Error(`Expected file at ${path}`);

    return file;
  }

  protected override async fetchFileContent(path: string, ref?: string): Promise<VersionedContent> {
    const file = await this.getRepoFile(path, ref);

    if (file.encoding === "base64") {
      return { content: fromBase64(file.content ?? "", path), version: file.sha };
    }

    const blob = await this.api.json(z.object({ content: z.string(), encoding: z.string() }), {
      path: `${this.repo}/git/blobs/${file.sha}`,
    });

    if (blob.encoding !== "base64") throw new Error(`Unsupported encoding for ${path}`);

    return { content: fromBase64(blob.content, path), version: file.sha };
  }

  /** What the directory of `path` lists at it on `ref`. */
  private async objectAt(path: string, ref: string): Promise<TreeObject | undefined> {
    const objects = await this.tree(projectPath(dirname(path)), ref, false);

    return objects.find((item) => item.path === basename(path));
  }

  /**
   * The hash of what stands at `path` on one commit, so what is checked is what the write is based on.
   * Read off the directory's listing, which downloads no content.
   */
  private async blobShaAt(path: string, ref: string): Promise<string | undefined> {
    const object = await this.objectAt(path, ref);

    // The contents API reads through a symlink, so the version a write names is the target's.
    return object?.mode === "120000" ? (await this.getRepoObject(path, ref)).sha : object?.sha;
  }

  // An LFS file's size in the tree is its pointer's, so it comes without one.
  async listMedia(): Promise<MediaFile[]> {
    const files = await this.listTree(this.mediaDirectory);
    const listed = await Promise.all(
      files.map(async (file) => {
        const pointer = (file.size ?? 0) < MAX_POINTER_SIZE && (await this.isLfsTracked(file.path));

        return pointer ? { ...file, size: undefined } : file;
      }),
    );

    return this.mediaFiles(listed);
  }

  /** Read in one query, a pointer standing for the size of its object. */
  async mediaSizes(paths: readonly string[]): Promise<Record<string, number | undefined>> {
    const repoPaths = paths.map((path) => this.mediaRepoPath(path));
    const blobs = new Map((await this.readBatch(repoPaths)).map((blob) => [blob.path, blob]));

    return Object.fromEntries(
      paths.map((path, index) => {
        const { text, size } = blobs.get(repoPaths[index]!) ?? {};

        return [path, (text ? parsePointer(text)?.size : undefined) ?? size];
      }),
    );
  }

  /** One listing answers for every path, however many directories they lie in. */
  protected async presentFiles(): Promise<string[]> {
    return (await this.listTree(this.mediaDirectory)).map((file) => file.path);
  }

  /** The object each of `expressions` names, read in one query selecting `fields` of each. */
  private async queryObjects<T>(
    object: z.ZodType<T>,
    expressions: readonly string[],
    fields: string,
  ): Promise<(T | null)[]> {
    const names = expressions.map((_, index) => `f${index}`);
    const { repository } = await this.api.graphql(
      z.object({ repository: z.record(z.string(), object.nullable()) }),
      `query ($owner: String!, $repo: String!, ${names.map((name) => `$${name}: String!`).join(", ")}) {
        repository(owner: $owner, name: $repo) {
          ${names.map((name) => `${name}: object(expression: $${name}) { ${fields} }`).join("\n")}
        }
      }`,
      {
        owner: this.config.owner,
        repo: this.config.repo,
        ...Object.fromEntries(expressions.map((expression, index) => [names[index], expression])),
      },
    );

    return names.map((name) => repository[name] ?? null);
  }

  private queryBlobs(ref: string, paths: readonly string[], fields: string) {
    return this.queryObjects(
      blobObject,
      paths.map((path) => `${ref}:${path}`),
      `... on Blob { ${fields} }`,
    );
  }

  protected override async readBatch(paths: readonly string[]): Promise<BatchedBlob[]> {
    const blobs = await this.queryBlobs(await this.readRef(), paths, "oid text byteSize");

    return paths.flatMap((path, index) => {
      const blob = blobs[index];

      // A symlink's blob holds its target's path, which only the contents API follows.
      return blob?.oid && !this.symlinks.has(path)
        ? [{ path, text: blob.text, size: blob.byteSize, version: blob.oid }]
        : [];
    });
  }

  protected fetchBlob(sha: string): Promise<Response> {
    return this.api.send({
      path: `${this.repo}/git/blobs/${sha}`,
      accept: "application/vnd.github.raw+json",
    });
  }

  protected async commitFile(
    path: string,
    content: string | Base64Content,
    message: string,
    { precondition, copyOf }: CommitOptions = {},
  ): Promise<string> {
    // Text comes inline with the tree, only a file's bytes take a blob of their own.
    const inline = typeof content === "string";
    const sha = inline ? blobSha(content) : await this.createBlob(content);

    await this.commitTree(
      [treeEntry(path, inline ? { content } : { sha })],
      [{ path, from: copyOf }],
      message,
      preconditionsFor(path, precondition),
    );

    return sha;
  }

  protected async removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void> {
    await this.commitTree(
      [treeEntry(path, { sha: null })],
      [{ path }],
      message,
      preconditionsFor(path, versioned(expectedVersion)),
    );
  }

  /**
   * Content up to 1 MB comes with the lookup, anything else from its `download_url`,
   * which carries its own short-lived token for a private repository.
   * An LFS file comes back as its pointer, which is served from the LFS server instead.
   */
  protected async readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent> {
    const { download_url, sha, content, encoding } = await this.getRepoFile(repoPath);
    const bytes = encoding === "base64" ? Uint8Array.fromBase64(content ?? "") : undefined;
    const object = bytes && (await this.servePointer(bytes, sha, range));

    if (object) return object;

    if (bytes && !range) return { body: bytes, version: sha };

    if (!download_url) throw new Error(`No download URL for ${repoPath}`);

    return { download: download_url, version: sha };
  }

  /** The blobs of `ref` go back as they are, an LFS pointer as well, so nothing is uploaded. */
  protected async restoreFiles(
    paths: readonly string[],
    ref: string,
    message: string,
  ): Promise<void> {
    const head = await this.readRef();
    const planned = await Promise.all(
      paths.map(async (path) => {
        const [source, current] = await Promise.all([
          this.objectAt(path, ref),
          this.blobShaAt(path, head),
        ]);
        const entry = treeEntry(path, source ? { sha: source.sha } : { sha: null });

        return {
          entry: source ? { ...entry, mode: source.mode } : entry,
          preconditions: preconditionsFor(
            path,
            current === undefined ? { absent: true } : { version: current },
          ),
        };
      }),
    );

    await this.commitTree(
      planned.map(({ entry }) => entry),
      paths.map((path) => ({ path })),
      message,
      planned.flatMap(({ preconditions }) => preconditions),
    );
  }

  protected async commitFiles(writes: readonly FileWrite[], message: string): Promise<void> {
    const planned = await Promise.all(writes.map((write) => this.planWrite(write)));

    await this.commitTree(
      planned.flatMap(({ entries }) => entries),
      touchedByWrites(writes),
      message,
      planned.flatMap(({ preconditions }) => preconditions),
    );
  }

  /** The tree entries of one write and what it requires of its paths. A file moved without content keeps its blob. */
  private async planWrite({ path, content, from, version }: FileWrite): Promise<{
    entries: TreeEntry[];
    preconditions: PathPrecondition[];
  }> {
    const source = from ?? path;
    let written: TreeEntry;
    let sourceSha = version;

    if (typeof content === "string") {
      written = treeEntry(path, { content });
    } else {
      // A move keeps the source's blob, which has to still be there.
      sourceSha ??= await this.blobShaAt(source, await this.readRef());

      if (sourceSha === undefined) {
        throw new HttpError(`"${source}" does not exist.`, "notFound");
      }

      written = treeEntry(path, { sha: sourceSha });
    }

    const entries = [written, ...(from === undefined ? [] : [treeEntry(from, { sha: null })])];
    const preconditions = [
      ...preconditionsFor(source, versioned(sourceSha)),
      ...(from === undefined ? [] : preconditionsFor(path, { absent: true })),
    ];

    return { entries, preconditions };
  }

  protected async doUpdate(message: string): Promise<void> {
    try {
      await this.api.run({
        path: `${this.repo}/merges`,
        method: "POST",
        body: {
          base: this.branch,
          head: this.config.branch,
          commit_message: message,
        },
      });
    } catch (err) {
      if (getErrorStatus(err) === 409) throw new MergeConflictError();

      throw err;
    }
  }

  protected async changeFile(path: string, ref: string): Promise<ReviewFile> {
    const url = `https://github.com/${this.config.owner}/${this.config.repo}/blob/${ref}/${encodeKeyPath(path)}`;
    const file = await found(this.getRepoObject(path, ref));

    // Content is left out past 1 MB.
    if (
      file?.type !== "file" ||
      file.encoding !== "base64" ||
      (file.size ?? 0) > MAX_REVIEW_BYTES
    ) {
      return { url, size: file?.size };
    }

    return this.reviewBytes(Uint8Array.fromBase64(file.content ?? ""), url);
  }

  protected async compareDraft(head: string, ref: string): Promise<DraftComparison> {
    // Only the commits are paged, the first page listing every file. Without paging they stop at 250.
    const pages: z.infer<typeof comparisonSchema>[] = [];
    const commits = await this.api.pages(
      comparisonSchema,
      { path: `${this.repo}/compare/${encodeKeyPath(head)}...${encodeKeyPath(ref)}` },
      (page) => {
        pages.push(page);

        return page.commits ?? [];
      },
    );
    const { behind_by, merge_base_commit, files, total_commits } = pages[0]!;
    const base = merge_base_commit.sha;

    if (!files) throw incompleteComparison();

    const behind = behind_by > 0;
    const changes = files.map(toFileChange);
    const messages =
      commits.length === total_commits ? commits.map(({ commit }) => commit.message) : undefined;

    const comparison = { base, changes, behind, messages };

    if (files.length < COMPARE_FILE_LIMIT) return comparison;

    const [before, after] = await Promise.all([this.objects(base), this.objects(ref)]);

    return { ...comparison, changes: compareReviewTrees(before, after, changes) };
  }

  private async objects(commit: string): Promise<Map<string, ReviewObject>> {
    return new Map(
      (await this.tree("", commit, true, true))
        .filter(({ type }) => type !== "tree")
        .map(({ path, sha, mode }) => [path, { id: sha, mode }]),
    );
  }

  // Only GraphQL deletes a ref on the condition of where it points.
  protected async deleteBranch({ sha }: Revision): Promise<boolean> {
    const { owner, repo } = this.config;
    const { repository } = await this.api.graphql(
      z.object({ repository: z.object({ id: z.string() }) }),
      "query ($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { id } }",
      { owner, repo },
    );
    const update = {
      name: `refs/heads/${this.branch}`,
      beforeOid: sha,
      afterOid: "0".repeat(40),
      force: true,
    };

    try {
      await this.api.graphql(
        z.unknown(),
        "mutation ($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
        { input: { repositoryId: repository.id, refUpdates: [update] } },
      );
    } catch (error) {
      const { draft } = await this.readHeads();

      // A rule may refuse the deletion.
      if (draft?.sha === sha) throw error;

      // Gone already, as a repository that deletes merged branches does itself.
      return !draft;
    }

    return true;
  }

  protected async listBranches(prefix: string): Promise<string[]> {
    return this.api.pages(
      z.array(z.object({ ref: z.string() })),
      { path: `${this.repo}/git/matching-refs/heads/${encodeKeyPath(prefix)}` },
      // Filtered again, since encoding the prefix drops its trailing slash.
      (refs) =>
        refs
          .map(({ ref }) => ref.slice("refs/heads/".length))
          .filter((branch) => branch.startsWith(prefix)),
    );
  }

  protected async readHeads(): Promise<Heads<GitHubCommit>> {
    // Named in full, since a tag may share a branch's name.
    const [draft = null, base = null] = await this.queryObjects(
      commitObject,
      [`refs/heads/${this.branch}`, `refs/heads/${this.defaultBranch}`],
      COMMIT_FIELDS,
    );

    return { draft, base };
  }

  protected async repeated({ tree, parents }: GitHubCommit): Promise<GitHubCommit | undefined> {
    if (parents.length !== 1) return undefined;

    const [below] = await this.queryObjects(commitObject, parents, COMMIT_FIELDS);

    return below?.tree === tree ? below : undefined;
  }

  protected async commitEmpty(head: GitHubCommit, message: string): Promise<string> {
    const sha = await this.commitOnTree(message, head.tree, head.sha);

    try {
      await this.advanceBranch(sha);
    } catch (error) {
      // Not a fast-forward, so the branch moved since it was read.
      const moved =
        getErrorStatus(error) === 422 && (await this.readHeads()).draft?.sha !== head.sha;

      throw moved ? changedAfterReview() : error;
    }

    return sha;
  }

  private async commitOnTree(message: string, tree: string, parent: string): Promise<string> {
    const { sha } = await this.api.json(gitObject, {
      path: `${this.repo}/git/commits`,
      method: "POST",
      body: { message, tree, parents: [parent] },
    });

    return sha;
  }

  /** Moves the draft branch without `force`, so a commit that landed in between fails this one. */
  private async advanceBranch(sha: string): Promise<void> {
    await this.api.run({
      path: `${this.repo}/git/refs/heads/${encodeKeyPath(this.branch)}`,
      method: "PATCH",
      body: { sha },
    });
  }

  // Hosts report commit statuses or check runs against the same immutable head.
  protected async readChecks(revision: string): Promise<CommitCheck[]> {
    const ref = encodeURIComponent(revision);
    const [combined, runs] = await Promise.all([
      this.api.pages(
        combinedStatus,
        { path: `${this.repo}/commits/${ref}/status` },
        (page) => page.statuses,
      ),
      this.api.pages(
        checkRunsSchema,
        { path: `${this.repo}/commits/${ref}/check-runs` },
        (page) => page.check_runs,
      ),
    ]);

    // A status reports `error` for a failure of its own, which an editor cannot
    // tell apart from the failure of what it checks.
    const statuses = combined.map((status) => ({
      name: status.context,
      state: status.state === "error" ? ("failure" as const) : status.state,
      url: status.target_url ?? undefined,
    }));

    const checkRuns = runs.flatMap((run) => {
      const state = run.status === "completed" ? CONCLUSION_STATE[run.conclusion ?? ""] : "pending";

      return state ? [{ name: run.name, state, url: run.details_url ?? undefined }] : [];
    });

    return [...statuses, ...checkRuns];
  }

  /** The draft's pull requests in `state`, most recently updated first. */
  private pulls<T>(state: "open" | "closed", schema: z.ZodType<T>): Promise<T[]> {
    return this.api.json(z.array(schema), {
      path: `${this.repo}/pulls`,
      query: {
        state,
        head: `${this.config.owner}:${this.branch}`,
        base: this.defaultBranch,
        sort: "updated",
        direction: "desc",
      },
    });
  }

  protected async isPublished(sha: string): Promise<boolean> {
    return (await this.pulls("closed", closedPull)).some(
      (pull) => pull.merged_at !== null && pull.head.sha === sha,
    );
  }

  protected async mergeIntoDefault(revision: Revision): Promise<void> {
    const pulls = await this.pulls("open", openPull);
    // The branch pair is what identifies it, an editable title says nothing.
    const { number } =
      pulls.find(
        ({ head, base }) =>
          head.ref === this.branch &&
          base.ref === this.defaultBranch &&
          head.repo?.id === base.repo.id,
      ) ??
      (await this.api.json(pullNumber, {
        path: `${this.repo}/pulls`,
        method: "POST",
        body: { title: PUBLISH_TITLE, head: this.branch, base: this.defaultBranch },
      }));
    const path = `${this.repo}/pulls/${number}`;

    try {
      await this.api.run({
        path: `${path}/merge`,
        method: "PUT",
        // GitHub's default message lists the build marker, which would skip the site deploy.
        body: {
          merge_method: "squash",
          commit_title: `${PUBLISH_TITLE} (#${number})`,
          commit_message: "Published with Astronaut CMS.",
          sha: revision.sha,
        },
      });
    } catch (error) {
      const pull = await this.api
        .json(z.object({ mergeable_state: z.string().optional() }), { path })
        .catch(() => undefined);

      throw await this.mergeRefusal(error, pull?.mergeable_state, revision);
    }

    // Published already, so a branch left behind is no failure of the editor's. One that moved
    // since holds a later commit and stays a draft, a leftover being removed on its next read.
    await this.dropBranch(revision);
  }

  private async createRef(sha: string): Promise<void> {
    await this.api.run({
      path: `${this.repo}/git/refs`,
      method: "POST",
      body: { ref: `refs/heads/${this.branch}`, sha },
    });
  }

  private async createBlob(content: Base64Content): Promise<string> {
    const { sha } = await this.api.json(gitObject, {
      path: `${this.repo}/git/blobs`,
      method: "POST",
      body: { content, encoding: "base64" },
      upload: true,
    });

    return sha;
  }

  /** Preconditions are checked on the parent and the ref moves without `force`, so a moved branch is rebuilt. */
  private async commitTree(
    treeEntries: TreeEntry[],
    touched: readonly Touched[],
    message: string,
    preconditions: PathPrecondition[],
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const draft = await this.draftHead();
      const sha = await this.createCommit(
        treeEntries,
        this.draftMessage(message, touched),
        draft ?? (await this.defaultHead()),
        preconditions,
      );

      try {
        if (draft) await this.advanceBranch(sha);
        else await this.createRef(sha);

        return;
      } catch (err) {
        if (getErrorStatus(err) !== 422) throw err;

        this.invalidate();

        // A branch that stands where it was read refused the write by a rule of the repository.
        if ((await this.draftHead())?.sha === draft?.sha) throw err;

        // A branch that keeps moving under the write is one to read again.
        if (attempt >= COMMIT_ATTEMPTS) throw new StaleWriteError(this.branch);
      }
    }
  }

  /** The first of `preconditions` that does not hold on `ref`, checked in one query. */
  private async unmetPrecondition(
    preconditions: readonly PathPrecondition[],
    ref: string,
  ): Promise<PathPrecondition | undefined> {
    const batches = await inParallel(chunked(preconditions, DETAIL_BATCH), (batch) =>
      this.queryBlobs(
        ref,
        batch.map(({ path }) => path),
        "oid",
      ),
    );
    const objects = batches.flat();

    for (const [index, required] of preconditions.entries()) {
      const { path, precondition } = required;

      if (satisfies(objects[index]?.oid, precondition)) continue;

      // A symlink's own id is not the version a write names, which `blobShaAt` follows it to.
      if (!satisfies(await this.blobShaAt(path, ref), precondition)) return required;
    }

    return undefined;
  }

  /** A commit of `treeEntries` on top of `parent`, made only where the preconditions hold there. */
  private async createCommit(
    treeEntries: TreeEntry[],
    message: string,
    parent: GitHubCommit,
    preconditions: PathPrecondition[],
  ): Promise<string> {
    const failed = await this.unmetPrecondition(preconditions, parent.sha);

    if (failed) throw failedPrecondition(failed.path, failed.precondition);

    const tree = await this.api.json(gitObject, {
      path: `${this.repo}/git/trees`,
      method: "POST",
      body: { base_tree: parent.tree, tree: treeEntries },
    });

    return this.commitOnTree(message, tree.sha, parent.sha);
  }
}

/** One path's precondition in the shape `commitTree` checks, or nothing to check. */
const preconditionsFor = (path: string, precondition?: Precondition) =>
  precondition === undefined ? [] : [{ path, precondition }];

const toFileChange = (file: z.infer<typeof changedFile>): FileChange => ({
  path: file.filename,
  kind: FILE_STATUS[file.status] ?? "modified",
  previousPath: file.previous_filename,
});
