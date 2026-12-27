import { z } from "astro/zod";
import type { CommitCheck, FileChange, MediaFile, ReviewFile } from "@/shared/types";
import {
  BranchedStorage,
  changedAfterReview,
  type Commit,
  incompleteComparison,
  compareReviewTrees,
  MAX_REVIEW_BYTES,
  fromBase64,
  PUBLISH_TITLE,
  type ReviewObject,
  type BatchedBlob,
  type Heads,
  type Revision,
  type DraftComparison,
  type BranchOptions,
  type CommitOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import { touchedByWrites, type Touched } from "@/server/storage/authorship";
import type { MediaContent, VersionedContent } from "@/server/storage/types";
import { MergeConflictError, StaleWriteError, found, getErrorStatus } from "@/server/storage/types";
import { ApiClient, Base64Content } from "@/server/storage/api";
import { ApiError, HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";
import { chunked, inParallel, sleep } from "@/shared/parallel";
import { DETAIL_BATCH } from "@/shared/operations";
import { BoundedCache } from "@/shared/coalesce";
import { lfsRemote, type LfsRemote } from "@/server/lfs";
import { fetchRange } from "@/server/ranges";
import type { ByteRange } from "@/shared/http";
import { joinUrl } from "@/shared/url";
import { occupied } from "@/server/library-path";
import { encodeKeyPath } from "@/shared/media";

interface GitLabConfig extends BranchOptions {
  project: string;
  branch: string;
  instanceUrl: string;
}

/** The GitLab API of one instance, with the caller's token attached. */
export function gitlabClient(instanceUrl: string, token: string): ApiClient {
  return new ApiClient(
    joinUrl(instanceUrl, "api/v4"),
    { authorization: `Bearer ${token}` },
    joinUrl(instanceUrl, "api/graphql"),
  );
}

/** What a null project means, as a query finds none under a former path, unlike the REST API. */
export const unknownProject = (project: string): string =>
  `GitLab shows this account no project "${project}". Check its access, and that \`storage.project\` is the current path if the project was renamed or moved.`;

/** An item of the repository tree API. */
const treeItem = z.object({
  id: z.string().min(1),
  mode: z.string().min(1),
  type: z.string(),
  path: z.string(),
});
const treeItems = z.array(treeItem);

/** Paths per versioned query, keeping the blobs and a `lastCommit` each within even GitLab's anonymous complexity limit of 200. */
const VERSIONED_BATCH = 30;

/**
 * Many blobs in one request, with the fields asked for beside their path and size.
 * The last commit of each of `versions` paths is asked for as `c0`, `c1` and so on, named `p0`, `p1`.
 */
function blobsQuery(fields: string, versions: number): string {
  const indices = Array.from({ length: versions }, (_, index) => index);

  return `query ($project: ID!, $ref: String!, $paths: [String!]!${indices.map((i) => `, $p${i}: String!`).join("")}) {
  project(fullPath: $project) {
    repository {
      blobs(ref: $ref, paths: $paths) { nodes { path size ${fields} } }
      ${indices.map((i) => `c${i}: lastCommit(ref: $ref, path: $p${i}) { sha }`).join(" ")}
    }
  }
}`;
}

const blobsSchema = z
  .object({
    // Null with errors where GitLab refuses the batch, such as one of more than 20 MB of text.
    blobs: z
      .object({
        nodes: z.array(
          z.object({
            path: z.string(),
            size: z.coerce.number(),
            rawSize: z.coerce.number().nullish(),
            rawTextBlob: z.string().nullish(),
          }),
        ),
      })
      .nullable(),
  })
  // The last commits, see `blobsQuery`.
  .catchall(z.object({ sha: z.string() }).nullish());

/** The heads of the draft and the default branch, read together since GitLab counts every request alike. */
const HEADS_QUERY = `query ($project: ID!, $draft: String!, $base: String!) {
  project(fullPath: $project) {
    repository {
      draft: commit(ref: $draft) { sha message committedDate }
      base: commit(ref: $base) { sha message committedDate }
    }
  }
}`;

const headCommit = z
  .object({ sha: z.string().min(1), message: z.string(), committedDate: z.string() })
  .transform(({ sha, message, committedDate }) => ({
    sha,
    message,
    date: Date.parse(committedDate),
  }))
  .nullable();

const headsSchema = z.object({ draft: headCommit, base: headCommit });

/** A file's content as a commit action carries it. */
const payload = (content?: string | Base64Content): Pick<CommitAction, "content" | "encoding"> => ({
  content,
  ...(content instanceof Base64Content && { encoding: "base64" }),
});

/** The bytes of a raw file, streamed on rather than held. */
function rawContent({ headers, body }: Response): string | Base64Content {
  const size = Number(headers.get("x-gitlab-size") ?? Number.NaN);

  if (size === 0) return "";

  if (!body || !Number.isSafeInteger(size)) {
    throw new ApiError(502, "GitLab answered a file without its size.");
  }

  return new Base64Content(() => body, size);
}

/** One action of a commit, in the shape GitLab's commits API takes. */
interface CommitAction {
  action: "create" | "update" | "delete" | "move";
  file_path: string;
  content?: string | Base64Content;
  encoding?: "text" | "base64";
  previous_path?: string;
  /** The commit the edit was based on, which GitLab refuses the whole commit for when the file moved on. */
  last_commit_id?: string;
}

const commitId = z.object({ id: z.string().min(1) });
const gitlabCommit = z.object({
  message: z.string(),
  committed_date: z.string(),
  parent_ids: z.array(z.string()),
});

const comparison = z.object({
  compare_timeout: z.boolean().optional(),
  commits: z.array(z.object({ message: z.string() })).optional(),
  diffs: z
    .array(
      z.object({
        new_path: z.string(),
        old_path: z.string().optional(),
        new_file: z.boolean().optional(),
        deleted_file: z.boolean().optional(),
        renamed_file: z.boolean().optional(),
      }),
    )
    .optional(),
});

/** The compare API lists this many files at most before it may be truncating. */
const COMPARE_FILE_LIMIT = 100;

/** Listings of directories by commit. */
const listings = new BoundedCache<TreeFile[] | undefined>(32);

const mergeRequest = z.object({
  iid: z.int().positive(),
  // GitLab can still be preparing the head when it returns the new request.
  sha: z.string().nullish(),
  detailed_merge_status: z.string().optional(),
  rebase_in_progress: z.boolean().optional(),
  diverged_commits_count: z.int().optional(),
});
type MergeRequest = z.infer<typeof mergeRequest>;

const openRequests = z.array(
  mergeRequest.extend({
    source_project_id: z.int().nullable(),
    target_project_id: z.int(),
    source_branch: z.string(),
    target_branch: z.string(),
  }),
);

/**
 * How long a request waits for GitLab's background work on a change request, and the first pause between asking.
 * Each pause doubles, so a slow GitLab is asked five times rather than twenty.
 */
const SETTLE_WAIT_MS = 10_000;
const SETTLE_POLL_MS = 500;

/** Merge states of a change request GitLab has not finished taking a push in for, which refuse a merge meanwhile. */
const PREPARING = new Set(["preparing", "checking", "unchecked"]);

const commitStatuses = z.array(
  z.object({
    name: z.string(),
    status: z.string(),
    target_url: z.string().nullable(),
  }),
);

// Skipped and manual jobs have not run, so they say nothing about the preview.
const NOT_RUN = new Set(["skipped", "manual"]);

// Every status not listed has not finished yet.
const FINISHED: Record<string, CommitCheck["state"]> = {
  success: "success",
  failed: "failure",
  canceled: "failure",
};

/** A commit, with its parents once it was read by its id, which the heads query cannot name. */
interface GitLabCommit extends Commit {
  parents?: string[];
}

export class GitLabStorage extends BranchedStorage<GitLabCommit> {
  private readonly config: GitLabConfig;
  private readonly api: ApiClient;
  protected readonly lfsRemote: LfsRemote;

  constructor(config: GitLabConfig, options: StorageOptions, token: string) {
    super(options, config);
    this.config = config;
    this.api = gitlabClient(config.instanceUrl, token);
    this.lfsRemote = lfsRemote({ ...config, type: "gitlab" }, token);
  }

  /** The `projects/<id>` prefix every call repeats, with the path id encoded whole. */
  private get project(): string {
    return `projects/${encodeURIComponent(this.config.project)}`;
  }

  private branchPath(branch: string): string {
    return `${this.project}/repository/branches/${encodeURIComponent(branch)}`;
  }

  protected get defaultBranch(): string {
    return this.config.branch;
  }

  /**
   * The items of a tree. `pagination=none`, of GitLab 17 but missing from its REST docs, answers a
   * recursive one whole, in one request rather than one for every hundred items.
   */
  private treeItems(query: {
    path?: string;
    ref: string;
    recursive: boolean;
  }): Promise<z.infer<typeof treeItems>> {
    const path = `${this.project}/repository/tree`;

    return query.recursive
      ? this.api.json(treeItems, { path, query: { ...query, pagination: "none" } })
      : this.api.pages(treeItems, { path, query }, (page) => page);
  }

  /** A path that does not exist answers 404 rather than nothing, which is not held. */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    const files = await this.acrossRequests(listings, [ref], `${recursive}:${path}`, async () => {
      const items = await found(this.treeItems({ path, ref, recursive }));

      return items
        ?.filter((item) => item.type === "blob")
        .map((item) => ({ path: item.path, version: item.id }));
    });

    return files ?? [];
  }

  /** A repository file's own bytes. GitLab encodes the whole path as one segment. */
  private filePath(path: string): string {
    return `${this.project}/repository/files/${encodeURIComponent(path)}`;
  }

  /** The JSON form carries `last_commit_id` beside the bytes, so one request reads the state too. */
  protected override async fetchFileContent(path: string, ref?: string): Promise<VersionedContent> {
    const file = await this.api.json(
      z.object({ content: z.string(), last_commit_id: z.string().min(1) }),
      {
        path: this.filePath(path),
        query: { ref: ref ?? (await this.readRef()) },
      },
    );

    return { content: fromBase64(file.content, path), version: file.last_commit_id };
  }

  /** The commit that last changed `path`, or undefined where the ref holds no such file. */
  private async lastCommitOf(path: string): Promise<string | undefined> {
    const response = await found(
      this.api.send({
        path: this.filePath(path),
        method: "HEAD",
        query: { ref: await this.readRef() },
      }),
    );

    return response && (response.headers.get("x-gitlab-last-commit-id") ?? "");
  }

  // The tree names every file but none of their sizes.
  async listMedia(): Promise<MediaFile[]> {
    return this.mediaFiles(await this.listTree(this.mediaDirectory));
  }

  async mediaSizes(paths: readonly string[]): Promise<Record<string, number | undefined>> {
    const repoPaths = paths.map((path) => this.mediaRepoPath(path));
    const sizes = await this.blobSizes(repoPaths);

    return Object.fromEntries(paths.map((path, index) => [path, sizes.get(repoPaths[index]!)]));
  }

  /** One batched blob lookup of the paths asked about, rather than a tree walk of the whole library. */
  protected async presentFiles(repoPaths: readonly string[]): Promise<Iterable<string>> {
    return (await this.blobSizes(repoPaths)).keys();
  }

  /** What `query` reads off the repository. */
  private async queryRepository<T>(
    repository: z.ZodType<T>,
    query: string,
    variables: Record<string, unknown>,
    partial = false,
  ): Promise<T> {
    const { project } = await this.api.graphql(
      z.object({ project: z.object({ repository }).nullable() }),
      query,
      { project: this.config.project, ...variables },
      partial,
    );

    // Null for a project the token cannot read, which is not one without files.
    if (!project) {
      throw new Error(unknownProject(this.config.project));
    }

    return project.repository;
  }

  /** One query of at most a batch of blobs, with their last commits where `versioned`. */
  private async queryBlobs(
    fields: string,
    paths: readonly string[],
    { versioned = false, partial = false } = {},
  ) {
    const versions = versioned ? paths : [];

    return this.queryRepository(
      blobsSchema,
      blobsQuery(fields, versions.length),
      {
        ref: await this.readRef(),
        paths,
        ...Object.fromEntries(versions.map((path, index) => [`p${index}`, path])),
      },
      partial,
    );
  }

  /** The size of each blob at `paths`, batched, since a size is what an upload limit is checked against. */
  private async blobSizes(paths: readonly string[]): Promise<Map<string, number>> {
    const batches = await Promise.all(
      chunked(paths, DETAIL_BATCH).map(async (batch) => {
        // `rawSize` is the file itself for an LFS pointer.
        const { blobs } = await this.queryBlobs("rawSize", batch);

        return blobs?.nodes ?? [];
      }),
    );

    return new Map(batches.flat().map(({ path, size, rawSize }) => [path, rawSize ?? size]));
  }

  protected override async readBatch(
    paths: readonly string[],
    versioned: boolean,
  ): Promise<BatchedBlob[]> {
    const batches = await Promise.all(
      chunked(paths, versioned ? VERSIONED_BATCH : DETAIL_BATCH).map((batch) =>
        this.readBlobs(batch, versioned),
      ),
    );

    return batches.flat();
  }

  // GitLab caps the text of one query at 20 MB, so a refused batch is asked for in halves. A file
  // refused on its own is left to a single read, which reports any real failure.
  // The last commit of a path is the `last_commit_id` a single read names as its version.
  private async readBlobs(paths: readonly string[], versioned: boolean): Promise<BatchedBlob[]> {
    const { blobs, ...rest } = await this.queryBlobs("rawTextBlob", paths, {
      versioned,
      partial: true,
    });

    if (!blobs && paths.length > 1) {
      const half = Math.ceil(paths.length / 2);
      const halves = await Promise.all(
        [paths.slice(0, half), paths.slice(half)].map((batch) => this.readBlobs(batch, versioned)),
      );

      return halves.flat();
    }

    const commits = new Map(paths.map((path, index) => [path, rest[`c${index}`]?.sha]));

    return (blobs?.nodes ?? []).map(({ path, size, rawTextBlob }) => ({
      path,
      text: rawTextBlob,
      size,
      version: commits.get(path),
    }));
  }

  protected fetchBlob(sha: string): Promise<Response> {
    return this.api.send({ path: `${this.project}/repository/blobs/${sha}/raw` });
  }

  protected async commitFile(
    path: string,
    content: string | Base64Content,
    message: string,
    { precondition, copyOf }: CommitOptions = {},
  ): Promise<string | undefined> {
    // GitLab tells create from update, which a precondition answers on its own. Only a write without one probes.
    const version = precondition && "version" in precondition ? precondition.version : undefined;
    const present =
      precondition === undefined
        ? (await this.lastCommitOf(path)) !== undefined
        : version !== undefined;

    return this.commit(
      [
        {
          action: present ? "update" : "create",
          file_path: path,
          ...payload(content),
          // GitLab rejects the field for a create.
          ...(present && version !== undefined && { last_commit_id: version }),
        },
      ],
      [{ path, from: copyOf }],
      message,
    );
  }

  protected async removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void> {
    await this.commit(
      [
        {
          action: "delete",
          file_path: path,
          ...(expectedVersion !== undefined && { last_commit_id: expectedVersion }),
        },
      ],
      [{ path }],
      message,
    );
  }

  /** GitLab has no pre-signed download URL, so the bytes are streamed through this server. `lfs` answers an LFS object rather than its pointer. */
  protected async readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent> {
    const ref = await this.readRef();
    const { headers, ...bytes } = await fetchRange(
      (forwarded) =>
        this.api.send({
          path: `${this.filePath(repoPath)}/raw`,
          query: { ref, lfs: true },
          headers: forwarded,
          allow: [416],
        }),
      range,
    );

    return {
      ...bytes,
      // Absent for an LFS object, whose route falls back to the short cache.
      version: headers.get("x-gitlab-blob-id") ?? undefined,
    };
  }

  // The raw bytes, which of an LFS file are its pointer, so no object is uploaded again.
  protected async restoreFiles(
    paths: readonly string[],
    ref: string,
    message: string,
  ): Promise<void> {
    const actions = await Promise.all(
      paths.map(async (path): Promise<CommitAction> => {
        const [source, current] = await Promise.all([
          found(this.api.send({ path: `${this.filePath(path)}/raw`, query: { ref } })),
          this.lastCommitOf(path),
        ]);
        const target = { file_path: path, ...(current && { last_commit_id: current }) };

        if (!source) return { action: "delete", ...target };

        return {
          action: current === undefined ? "create" : "update",
          ...target,
          ...payload(rawContent(source)),
        };
      }),
    );

    await this.commit(
      actions,
      paths.map((path) => ({ path })),
      message,
    );
  }

  // A move without content keeps the file's own.
  protected async commitFiles(writes: readonly FileWrite[], message: string): Promise<void> {
    const actions = writes.map(({ path, content, from, version }): CommitAction => ({
      action: from === undefined ? "update" : "move",
      file_path: path,
      ...payload(content),
      previous_path: from,
      last_commit_id: version,
    }));

    await this.commit(actions, touchedByWrites(writes), message);
  }

  /** Rebases the draft through its change request, GitLab having no merge of two branches without one. */
  protected async doUpdate(): Promise<void> {
    const url = this.requestPath(await this.openRequest());

    await this.api.run({ path: `${url}/rebase`, method: "PUT" });

    // The rebase runs in the background, and a slow one simply shows on a later read.
    const request = await this.settled(url, (current) => !current.rebase_in_progress, {
      include_rebase_in_progress: true,
      include_diverged_commits_count: true,
    });

    // A finished rebase that left the draft behind ran into a conflict.
    if (!request.rebase_in_progress && (request.diverged_commits_count ?? 0) > 0)
      throw new MergeConflictError();
  }

  private requestPath({ iid }: MergeRequest): string {
    return `${this.project}/merge_requests/${iid}`;
  }

  /** The change request once `ready` holds of it, or as it stands when GitLab takes longer. */
  private async settled(
    url: string,
    ready: (request: MergeRequest) => boolean,
    query?: Record<string, boolean>,
  ): Promise<MergeRequest> {
    for (let delay = SETTLE_POLL_MS, waited = 0; ; waited += delay, delay *= 2) {
      const request = await this.api.json(mergeRequest, { path: url, query });

      if (ready(request) || waited + delay > SETTLE_WAIT_MS) return request;

      await sleep(delay);
    }
  }

  protected async isPublished(sha: string): Promise<boolean> {
    const requests = await this.api.json(z.array(z.object({ sha: z.string().nullish() })), {
      path: `${this.project}/merge_requests`,
      query: { ...this.branchPair(), state: "merged", order_by: "updated_at" },
    });

    return requests.some((request) => request.sha === sha);
  }

  // GitLab removes the source branch as part of the merge.
  protected async mergeIntoDefault(revision: Revision): Promise<void> {
    const opened = await this.openRequest();
    const url = this.requestPath(opened);
    // GitLab takes a push into the request in the background, and pins the merge to the head it has seen.
    const ready = ({ sha, detailed_merge_status }: MergeRequest) =>
      sha === revision.sha && !PREPARING.has(detailed_merge_status ?? "");

    if (!ready(opened)) await this.settled(url, ready);

    try {
      await this.api.run({
        path: `${url}/merge`,
        method: "PUT",
        body: {
          sha: revision.sha,
          squash: true,
          squash_commit_message: PUBLISH_TITLE,
          should_remove_source_branch: true,
        },
      });
    } catch (error) {
      const failed = await this.api.json(mergeRequest, { path: url }).catch(() => undefined);
      // GitLab answers an editor who may not merge into the branch with a 401, which is no lapsed session.
      const refused =
        getErrorStatus(error) === 401 ? new ApiError(403, errorMessage(error)) : error;

      throw await this.mergeRefusal(refused, failed?.detailed_merge_status, revision);
    }
  }

  private branchPair() {
    return { source_branch: this.branch, target_branch: this.defaultBranch };
  }

  /** The draft's open change request, opened where there is none. It stays open for an approval. */
  private async openRequest(): Promise<MergeRequest> {
    const path = `${this.project}/merge_requests`;
    const branches = this.branchPair();
    const requests = await this.api.json(openRequests, {
      path,
      query: { ...branches, state: "opened" },
    });

    // The branch pair is what identifies it, an editable title says nothing.
    return (
      requests.find(
        (mr) =>
          mr.source_branch === branches.source_branch &&
          mr.target_branch === branches.target_branch &&
          mr.source_project_id != null &&
          mr.source_project_id === mr.target_project_id,
      ) ??
      (await this.api.json(mergeRequest, {
        path,
        method: "POST",
        body: { ...branches, title: PUBLISH_TITLE },
      }))
    );
  }

  protected async changeFile(path: string, ref: string): Promise<ReviewFile> {
    const url = joinUrl(
      this.config.instanceUrl,
      `${encodeKeyPath(this.config.project)}/-/blob/${ref}/${encodeKeyPath(path)}`,
    );
    const file = await found(this.api.send({ path: `${this.filePath(path)}/raw`, query: { ref } }));
    const size = Number(file?.headers.get("x-gitlab-size") ?? Number.NaN);

    if (!file || !Number.isSafeInteger(size) || size > MAX_REVIEW_BYTES) {
      await file?.body?.cancel();

      return { url, size: Number.isSafeInteger(size) ? size : undefined };
    }

    return this.reviewBytes(await file.bytes(), url);
  }

  protected async compareDraft(head: string, ref: string): Promise<DraftComparison> {
    const { id: base } = await this.api.json(commitId, {
      path: `${this.project}/repository/merge_base`,
      query: { "refs[]": [head, ref] },
    });

    const { compare_timeout, diffs, commits } = await this.api.json(comparison, {
      path: `${this.project}/repository/compare`,
      query: { from: base, to: ref, straight: true },
    });

    if (!compare_timeout && !diffs) throw incompleteComparison();

    const reported = compare_timeout
      ? []
      : (diffs ?? []).map((diff): FileChange => ({
          path: diff.new_path,
          kind: diff.new_file
            ? "added"
            : diff.deleted_file
              ? "deleted"
              : diff.renamed_file
                ? "renamed"
                : "modified",
          previousPath: diff.renamed_file ? diff.old_path : undefined,
        }));

    const messages = commits?.map(({ message }) => message);

    // GitLab flags a diff list it cut or gave up on in `compare_timeout`, and a long one is not trusted either.
    // Only then are both trees walked.
    if (!compare_timeout && reported.length < COMPARE_FILE_LIMIT) {
      return { base, messages, changes: reported };
    }

    const [before, after] = await Promise.all([this.reviewObjects(base), this.reviewObjects(ref)]);

    return { base, messages, changes: compareReviewTrees(before, after, reported) };
  }

  private async reviewObjects(ref: string): Promise<Map<string, ReviewObject>> {
    const items = await this.treeItems({ ref, recursive: true });

    return new Map(
      items.filter(({ type }) => type !== "tree").map(({ path, id, mode }) => [path, { id, mode }]),
    );
  }

  protected async deleteBranch({ sha, date }: Revision): Promise<boolean> {
    // GitLab compares the date of the commit the branch stands at, which a save within its second shares.
    // So any such save has landed before the branch is read again. The margin is for clocks that differ.
    await sleep(Math.min(Math.max(date + 2000 - Date.now(), 0), 2000));

    // Listed before the deletion, after which a new draft may have opened its own.
    const requests = await this.api.json(z.array(mergeRequest.pick({ iid: true })), {
      path: `${this.project}/merge_requests`,
      query: { ...this.branchPair(), state: "opened" },
    });

    const { draft } = await this.readHeads();

    if (draft && draft.sha !== sha) return false;

    // A branch gone already is no failure.
    const { status } = await this.api.send({
      path: this.branchPath(this.branch),
      method: "DELETE",
      headers: { "if-unmodified-since": new Date(date).toUTCString() },
      allow: [404, 412],
    });

    if (status === 412) return false;

    // The open change request goes too, so a later draft never inherits it or its approvals.
    // The draft is gone by now, so failing to close it is no failure.
    await Promise.allSettled(
      requests.map(({ iid }) =>
        this.api.run({
          path: `${this.project}/merge_requests/${iid}`,
          method: "PUT",
          body: { state_event: "close" },
        }),
      ),
    );

    return true;
  }

  // A leading `^` makes the search a prefix match.
  protected async listBranches(prefix: string): Promise<string[]> {
    const branches = await this.api.pages(
      z.array(z.object({ name: z.string() })),
      { path: `${this.project}/repository/branches`, query: { search: `^${prefix}` } },
      (page) => page.map(({ name }) => name),
    );

    return branches.filter((name) => name.startsWith(prefix));
  }

  protected readHeads(): Promise<Heads<GitLabCommit>> {
    // Named in full, since a tag may share a branch's name.
    return this.queryRepository(headsSchema, HEADS_QUERY, {
      draft: `refs/heads/${this.branch}`,
      base: `refs/heads/${this.defaultBranch}`,
    });
  }

  private async commitAt(sha: string): Promise<Required<GitLabCommit>> {
    const { message, committed_date, parent_ids } = await this.api.json(gitlabCommit, {
      path: `${this.project}/repository/commits/${sha}`,
    });

    return { sha, message, date: Date.parse(committed_date), parents: parent_ids };
  }

  protected async repeated(commit: GitLabCommit): Promise<GitLabCommit | undefined> {
    const { sha } = commit;
    const [parents, diff] = await Promise.all([
      commit.parents ?? this.commitAt(sha).then(({ parents }) => parents),
      this.api.json(z.array(z.unknown()), {
        path: `${this.project}/repository/commits/${sha}/diff`,
      }),
    ]);
    const [parent, ...others] = parents;

    if (parent === undefined || others.length > 0 || diff.length > 0) return undefined;

    return this.commitAt(parent);
  }

  // An empty commit needs GitLab 18.8, which added `allow_empty`.
  protected async commitEmpty(head: Commit, message: string): Promise<string> {
    const { id, parent_ids } = await this.api.json(
      commitId.extend({ parent_ids: z.array(z.string()) }),
      {
        path: `${this.project}/repository/commits`,
        method: "POST",
        body: { branch: this.branch, commit_message: message, actions: [], allow_empty: true },
      },
    );

    if (parent_ids.length !== 1 || parent_ids[0] !== head.sha) throw changedAfterReview();

    return id;
  }

  protected async readChecks(revision: string, branch: string): Promise<CommitCheck[]> {
    const statuses = await this.api.pages(
      commitStatuses,
      { path: `${this.project}/repository/commits/${revision}/statuses`, query: { ref: branch } },
      (page) => page,
    );

    return statuses
      .filter(({ status }) => !NOT_RUN.has(status))
      .map(({ name, status, target_url }) => ({
        name,
        state: FINISHED[status] ?? "pending",
        url: target_url ?? undefined,
      }));
  }

  /** One commit of every action, refused whole where any of their preconditions fails. */
  private async commit(
    actions: CommitAction[],
    touched: readonly Touched[],
    message: string,
    retry = true,
  ): Promise<string | undefined> {
    const head = await this.draftHead();
    // A streamed file is spent with the request, so only whoever holds it can send it again.
    const streamed = actions.some((action) => action.content instanceof Base64Content);

    let created: z.infer<typeof commitId>;
    try {
      created = await this.api.json(commitId, {
        path: `${this.project}/repository/commits`,
        method: "POST",
        body: {
          branch: this.branch,
          commit_message: this.draftMessage(message, touched),
          actions,
          ...(head ? {} : { start_branch: this.defaultBranch }),
        },
        upload: actions.some((action) => action.encoding === "base64"),
      });
    } catch (err) {
      if (getErrorStatus(err) !== 400) throw err;

      // The cached head may be the stale one the refusal is about.
      this.invalidate();

      const refusal = await this.refusal(actions);

      if (refusal) throw refusal;

      // A concurrent save may have created or moved the draft branch since the head was read.
      if (streamed && (await this.draftHead())?.sha !== head?.sha) {
        throw new HttpError("The draft changed while the file was sent. Try again.", "upstream", {
          cause: err,
          retryAfter: 1,
        });
      }

      if (!head && retry && !streamed) return this.commit(actions, touched, message, false);

      throw err;
    }

    return created.id;
  }

  /** The last commit of each of `paths` that holds a file, read a batch at a time. */
  private async lastCommitsOf(paths: readonly string[]): Promise<Map<string, string>> {
    const batches = await inParallel(chunked(paths, VERSIONED_BATCH), async (batch) => {
      const { blobs, ...rest } = await this.queryBlobs("", batch, { versioned: true });

      return (blobs?.nodes ?? []).map(
        ({ path }) => [path, rest[`c${batch.indexOf(path)}`]?.sha ?? ""] as const,
      );
    });

    return new Map(batches.flat());
  }

  /**
   * Why the first action whose precondition no longer holds is refused, if one is. GitLab answers a stale
   * `last_commit_id` and an occupied path alike with a 400, so the files are looked at again.
   */
  private async refusal(actions: CommitAction[]): Promise<Error | undefined> {
    const paths = actions.flatMap(({ file_path, previous_path = file_path }) => [
      file_path,
      previous_path,
    ]);
    const commits = await this.lastCommitsOf([...new Set(paths)]);

    for (const { action, file_path, previous_path, last_commit_id } of actions) {
      const target = commits.get(file_path);
      const source = previous_path === undefined ? undefined : commits.get(previous_path);

      if ((action === "create" || action === "move") && target !== undefined) {
        return occupied(file_path);
      }

      const moved = last_commit_id !== undefined && (source ?? target) !== last_commit_id;
      const vanished = action === "move" && source === undefined;

      if (moved || vanished) return new StaleWriteError(previous_path ?? file_path);
    }

    return undefined;
  }
}
