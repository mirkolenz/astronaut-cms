import { join } from "pathe";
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
  type BranchHead,
  type Revision,
  type DraftComparison,
  type BranchOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import { touchedByWrites, type Touched } from "@/server/storage/authorship";
import type { MediaContent, Precondition, VersionedContent } from "@/server/storage/types";
import { MergeConflictError, StaleWriteError, found, getErrorStatus } from "@/server/storage/types";
import { ApiClient, Base64Content, graphqlError, graphqlErrors } from "@/server/storage/api";
import { ApiError, HttpError } from "@/server/errors";
import { errorMessage } from "@/shared/errors";
import { BLOB_BATCH, chunked, peek } from "@/server/parallel";
import { BoundedCache } from "@/shared/coalesce";
import {
  lfsRemote,
  MAX_POINTER_SIZE,
  pointerIn,
  type LfsObject,
  type LfsRemote,
} from "@/server/lfs";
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
export function gitlabClient(instanceUrl: string, token: string, api = "api/v4"): ApiClient {
  return new ApiClient(joinUrl(instanceUrl, api), {
    authorization: `Bearer ${token}`,
  });
}

/** An item of the repository tree API. */
interface TreeItem extends ReviewObject {
  type: string;
  path: string;
}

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

const blobsSchema = z.object({
  data: z
    .object({
      project: z
        .object({
          repository: z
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
            .catchall(z.object({ sha: z.string() }).nullish()),
        })
        .nullable(),
    })
    .nullish(),
  errors: graphqlErrors,
});

/** A file's content as a commit action carries it. */
const payload = (content?: string | Base64Content): Pick<CommitAction, "content" | "encoding"> => ({
  content,
  ...(content instanceof Base64Content && { encoding: "base64" }),
});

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

interface GitLabCommit {
  id: string;
  message: string;
  committed_date: string;
  parent_ids?: string[];
}

/** The compare API lists this many files at most before it may be truncating. */
const COMPARE_FILE_LIMIT = 100;

/** Recursive trees of whole commits by project and sha, which never change, so a large review is walked once. */
const snapshots = new BoundedCache<Map<string, ReviewObject>>(2);

interface MergeRequest {
  iid: number;
  title: string;
  sha: string;
  source_project_id: number | null;
  target_project_id: number;
  source_branch: string;
  target_branch: string;
  detailed_merge_status?: string;
  merge_error?: string | null;
  rebase_in_progress?: boolean;
  /** How many commits of the target branch the source lacks. */
  diverged_commits_count?: number;
}

/** How long a request waits for GitLab's background work on a change request, and how often it asks. */
const SETTLE_WAIT_MS = 10_000;
const SETTLE_POLL_MS = 500;

/** Merge states of a change request GitLab has not finished taking a push in for, which refuse a merge meanwhile. */
const PREPARING = new Set(["preparing", "checking", "unchecked"]);

interface CommitStatus {
  name: string;
  status: string;
  target_url: string | null;
}

// Skipped and manual jobs have not run, so they say nothing about the preview.
const NOT_RUN = new Set(["skipped", "manual"]);

// Every status not listed has not finished yet.
const FINISHED: Record<string, CommitCheck["state"]> = {
  success: "success",
  failed: "failure",
  canceled: "failure",
};

export class GitLabStorage extends BranchedStorage {
  private readonly config: GitLabConfig;
  private readonly api: ApiClient;
  private readonly graphql: ApiClient;
  protected readonly lfsRemote: LfsRemote;

  constructor(config: GitLabConfig, options: StorageOptions, token: string) {
    super(options, config);
    this.config = config;
    this.api = gitlabClient(config.instanceUrl, token);
    this.graphql = gitlabClient(config.instanceUrl, token, "api/graphql");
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
  }): Promise<TreeItem[]> {
    const path = `${this.project}/repository/tree`;

    return query.recursive
      ? this.api.json<TreeItem[]>({ path, query: { ...query, pagination: "none" } })
      : this.api.pages<TreeItem[], TreeItem>({ path, query }, (page) => page);
  }

  /** A path that does not exist answers 404 rather than nothing. */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    const items = await found(this.treeItems({ path, ref, recursive }));

    return (items ?? [])
      .filter((item) => item.type === "blob")
      .map((item) => ({ path: item.path, version: item.id }));
  }

  /** A repository file's own bytes. GitLab encodes the whole path as one segment. */
  private filePath(path: string): string {
    return `${this.project}/repository/files/${encodeURIComponent(path)}`;
  }

  /** The JSON form carries `last_commit_id` beside the bytes, so one request reads the state too. */
  protected override async fetchFileContent(path: string): Promise<VersionedContent> {
    const file = await this.api.json<{
      content: string;
      last_commit_id: string;
    }>({
      path: this.filePath(path),
      query: { ref: await this.readRef() },
    });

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
    const files = this.mediaFiles(await this.listTree(this.mediaDirectory));
    const repoPath = (file: MediaFile): string => join(this.mediaDirectory, file.path);
    const sizes = await this.blobSizes(files.map(repoPath));

    return files.map((file) => ({ ...file, size: sizes.get(repoPath(file)) ?? 0 }));
  }

  /** One batched blob lookup of the paths asked about, rather than a tree walk of the whole library. */
  protected async presentFiles(repoPaths: readonly string[]): Promise<Iterable<string>> {
    return (await this.blobSizes(repoPaths)).keys();
  }

  /** One query of at most a batch of blobs, with their last commits where `versioned`. */
  private async queryBlobs(fields: string, paths: readonly string[], versioned = false) {
    const ref = await this.readRef();
    const versions = versioned ? paths : [];

    const response = await this.graphql.send({
      path: "",
      method: "POST",
      body: {
        query: blobsQuery(fields, versions.length),
        variables: {
          project: this.config.project,
          ref,
          paths,
          ...Object.fromEntries(versions.map((path, index) => [`p${index}`, path])),
        },
      },
    });

    return { ...blobsSchema.parse(await response.json()), headers: response.headers };
  }

  /** The size of each blob at `paths`, batched, since a size is what an upload limit is checked against. */
  private async blobSizes(paths: readonly string[]): Promise<Map<string, number>> {
    const batches = await Promise.all(
      chunked(paths, BLOB_BATCH).map(async (batch) => {
        // `rawSize` is the file itself for an LFS pointer.
        const { data, errors, headers } = await this.queryBlobs("rawSize", batch);

        if (errors?.length) throw graphqlError("GitLab", errors, headers);

        // Null for a project the token cannot read, which is not one without files.
        if (!data?.project) {
          throw new Error(
            `GitLab: project "${this.config.project}" is not readable with this token.`,
          );
        }

        return data.project.repository.blobs?.nodes ?? [];
      }),
    );

    return new Map(batches.flat().map((blob) => [blob.path, blob.rawSize ?? blob.size]));
  }

  protected override async readBatch(
    paths: readonly string[],
    versioned: boolean,
  ): Promise<BatchedBlob[]> {
    const batches = await Promise.all(
      chunked(paths, versioned ? VERSIONED_BATCH : BLOB_BATCH).map((batch) =>
        this.readBlobs(batch, versioned),
      ),
    );

    return batches.flat();
  }

  // GitLab caps the text of one query at 20 MB, so a refused batch is asked for in halves. A file
  // refused on its own is left to a single read, which reports any real failure.
  // The last commit of a path is the `last_commit_id` a single read names as its version.
  private async readBlobs(paths: readonly string[], versioned: boolean): Promise<BatchedBlob[]> {
    const { data } = await this.queryBlobs("rawTextBlob", paths, versioned);
    const repository = data?.project?.repository;

    if (repository?.blobs === null && paths.length > 1) {
      const half = Math.ceil(paths.length / 2);
      const halves = await Promise.all(
        [paths.slice(0, half), paths.slice(half)].map((batch) => this.readBlobs(batch, versioned)),
      );

      return halves.flat();
    }

    const commits = new Map(paths.map((path, index) => [path, repository?.[`c${index}`]?.sha]));

    return (repository?.blobs?.nodes ?? []).map(({ path, size, rawTextBlob }) => ({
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
    precondition?: Precondition,
    copyOf?: string,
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

  protected async readPointer(path: string): Promise<LfsObject | null> {
    const response = await this.api.send({
      path: `${this.filePath(path)}/raw`,
      query: { ref: await this.readRef() },
    });

    if (!response.body) return null;

    const { head, body } = await peek(response.body, MAX_POINTER_SIZE);

    await body.cancel();

    return pointerIn(head);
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
    for (const deadline = Date.now() + SETTLE_WAIT_MS; ;) {
      const request = await this.api.json<MergeRequest>({ path: url, query });

      if (ready(request) || Date.now() >= deadline) return request;

      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    }
  }

  protected async isPublished(sha: string): Promise<boolean> {
    const requests = await this.api.json<MergeRequest[]>({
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
      const failed = await this.api.json<MergeRequest>({ path: url }).catch(() => undefined);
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
    const requests = await this.api.json<MergeRequest[]>({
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
      (await this.api.json<MergeRequest>({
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

  protected async compareDraft(ref: string, verify: boolean): Promise<DraftComparison> {
    const { id: base } = await this.api.json<{ id: string }>({
      path: `${this.project}/repository/merge_base`,
      query: { "refs[]": [this.defaultBranch, ref] },
    });

    if (!base) throw incompleteComparison();

    const { compare_timeout, diffs, commits } = await this.api.json<{
      compare_timeout: boolean;
      // Every commit of the range for a signed in caller, oldest first.
      commits?: Array<{ message: string }>;
      diffs: Array<{
        new_path: string;
        old_path: string;
        new_file: boolean;
        deleted_file: boolean;
        renamed_file: boolean;
      }>;
    }>({
      path: `${this.project}/repository/compare`,
      query: { from: base, to: ref, straight: true },
    });

    if (!compare_timeout && !Array.isArray(diffs)) throw incompleteComparison();

    const reported = compare_timeout
      ? []
      : diffs.map((diff): FileChange => ({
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

    // A long list may be capped silently, so the tree comparison replaces it for review and writes alike.
    const capped = compare_timeout || reported.length >= COMPARE_FILE_LIMIT;

    if (!verify && !capped) return { base, messages, changes: reported };

    const [before, after] = await Promise.all([this.reviewObjects(base), this.reviewObjects(ref)]);
    const changes = compareReviewTrees(before, after, reported);

    if (!capped && changes.length !== reported.length) throw incompleteComparison();

    return { base, messages, changes };
  }

  // Only a finished walk is cached, so no request waits on or fails with another's.
  private async reviewObjects(ref: string): Promise<Map<string, ReviewObject>> {
    const key = [this.config.instanceUrl, this.config.project, ref].join("\0");
    const cached = snapshots.get(key);

    if (cached) return cached;

    const items = await this.treeItems({ ref, recursive: true });

    if (items.some((item) => !item.id || !item.mode)) throw incompleteComparison();

    const objects = new Map(
      items.filter(({ type }) => type !== "tree").map(({ path, id, mode }) => [path, { id, mode }]),
    );

    snapshots.set(key, objects);

    return objects;
  }

  // The open change request goes too, so a later draft never inherits it or its approvals.
  protected async deleteBranch(): Promise<void> {
    const requests = await this.api.json<MergeRequest[]>({
      path: `${this.project}/merge_requests`,
      query: { ...this.branchPair(), state: "opened" },
    });

    await Promise.all(
      requests.map(({ iid }) =>
        this.api.run({
          path: `${this.project}/merge_requests/${iid}`,
          method: "PUT",
          body: { state_event: "close" },
        }),
      ),
    );

    try {
      await this.api.run({ path: this.branchPath(this.branch), method: "DELETE" });
    } catch (err) {
      if (getErrorStatus(err) !== 404) throw err;
    }
  }

  // A leading `^` makes the search a prefix match.
  protected async listBranches(prefix: string): Promise<string[]> {
    const branches = await this.api.pages<{ name: string }[], string>(
      { path: `${this.project}/repository/branches`, query: { search: `^${prefix}` } },
      (page) => page.map(({ name }) => name),
    );

    return branches.filter((name) => name.startsWith(prefix));
  }

  // An empty commit needs GitLab 18.8, which added `allow_empty`.
  protected async readHead(branch: string): Promise<BranchHead> {
    const { commit } = await this.api.json<{ commit: GitLabCommit }>({
      path: this.branchPath(branch),
    });

    return {
      ...this.commitOf(commit),
      commitEmpty: async (message) => {
        const { id, parent_ids } = await this.api.json<{ id: string; parent_ids: string[] }>({
          path: `${this.project}/repository/commits`,
          method: "POST",
          body: { branch, commit_message: message, actions: [], allow_empty: true },
        });

        if (!id || parent_ids?.length !== 1 || parent_ids[0] !== commit.id)
          throw changedAfterReview();

        return id;
      },
    };
  }

  private commitOf(commit: GitLabCommit): Commit {
    const parent = commit.parent_ids?.length === 1 ? commit.parent_ids[0] : undefined;

    return {
      sha: commit.id,
      message: commit.message,
      date: Date.parse(commit.committed_date),
      repeated: async () => {
        if (!parent) return undefined;

        const diff = await this.api.json<unknown[]>({
          path: `${this.project}/repository/commits/${commit.id}/diff`,
        });

        return diff.length === 0
          ? this.commitOf(
              await this.api.json<GitLabCommit>({
                path: `${this.project}/repository/commits/${parent}`,
              }),
            )
          : undefined;
      },
    };
  }

  protected async readChecks(revision: string, branch: string): Promise<CommitCheck[]> {
    const statuses = await this.api.pages<CommitStatus[], CommitStatus>(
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
    const head = await this.writeHead();
    // A streamed file is spent with the request, so only whoever holds it can send it again.
    const streamed = actions.some((action) => action.content instanceof Base64Content);

    let created: { id?: string };
    try {
      created = await this.api.json<{ id?: string }>({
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
      if (streamed && (await this.writeHead()) !== head) {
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

  /** Why the first action whose precondition no longer holds is refused, if one is. */
  private async refusal(actions: CommitAction[]): Promise<Error | undefined> {
    const refusals = await Promise.all(actions.map((action) => this.actionRefusal(action)));

    return refusals.find(Boolean);
  }

  /** GitLab answers a stale `last_commit_id` and an occupied path alike with a 400, so the files are looked at again. */
  private async actionRefusal({
    action,
    file_path,
    previous_path,
    last_commit_id,
  }: CommitAction): Promise<Error | undefined> {
    const [target, source] = await Promise.all([
      this.lastCommitOf(file_path),
      previous_path === undefined ? undefined : this.lastCommitOf(previous_path),
    ]);

    if ((action === "create" || action === "move") && target !== undefined) {
      return occupied(file_path);
    }

    const moved = last_commit_id !== undefined && (source ?? target) !== last_commit_id;
    const vanished = action === "move" && source === undefined;

    return moved || vanished ? new StaleWriteError(previous_path ?? file_path) : undefined;
  }
}
