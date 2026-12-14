import { join } from "pathe";
import { z } from "astro/zod";
import type { CommitCheck, FileChange, MediaFile } from "@/shared/types";
import { libraryPathError } from "@/shared/validation";
import {
  BranchedStorage,
  changedAfterReview,
  incompleteComparison,
  fromBase64,
  type BranchHead,
  type BranchOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import type {
  ChangeRequestSummary,
  MediaContent,
  Precondition,
  VersionedContent,
} from "@/server/storage/types";
import {
  MergeConflictError,
  StaleWriteError,
  exists,
  found,
  getErrorStatus,
} from "@/server/storage/types";
import { ApiClient } from "@/server/storage/api";
import { chunked } from "@/server/parallel";
import { gitlabLfs, type LfsRemote } from "@/server/lfs";
import { fetchRange } from "@/server/ranges";
import type { ByteRange } from "@/shared/http";
import { joinUrl } from "@/shared/url";
import { occupied } from "@/server/library-path";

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

/** A page of the repository tree API. */
const treeSchema = z.array(z.object({ type: z.string(), path: z.string(), id: z.string() }));

/**
 * The tree API reports no sizes, so they come from GraphQL, which names many
 * blobs per request. `rawSize` is the file itself where the blob is an LFS
 * pointer. Both are `BigInt` scalars, which GitLab serializes as strings.
 */
const BLOB_SIZES = `query ($project: ID!, $ref: String!, $paths: [String!]!) {
  project(fullPath: $project) {
    repository { blobs(ref: $ref, paths: $paths) { nodes { path size rawSize } } }
  }
}`;

const blobSizesSchema = z.object({
  data: z
    .object({
      project: z
        .object({
          repository: z.object({
            blobs: z.object({
              nodes: z.array(
                z.object({
                  path: z.string(),
                  size: z.coerce.number(),
                  rawSize: z.coerce.number().nullish(),
                }),
              ),
            }),
          }),
        })
        .nullable(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

/** How many blobs one size query names, well inside GitLab's query complexity limit. */
const BLOB_BATCH = 100;

/** One action of a commit, in the shape GitLab's commits API takes. */
interface CommitAction {
  action: "create" | "update" | "delete" | "move";
  file_path: string;
  content?: string;
  encoding?: "text" | "base64";
  previous_path?: string;
  /**
   * The commit the edit was based on. GitLab refuses the whole commit when the
   * file has moved on since, which is the precondition this backend enforces
   * with; it is also what `last_commit_id` on a read reports.
   */
  last_commit_id?: string;
}

interface MergeRequest {
  iid: number;
  source_project_id: number | null;
  target_project_id: number;
  source_branch: string;
  target_branch: string;
  title: string;
  web_url: string;
  detailed_merge_status?: string;
  merge_error?: string | null;
}

interface CommitStatus {
  name: string;
  status: string;
  target_url: string | null;
}

// What `detailed_merge_status` says of a request GitLab cannot merge as it
// stands for want of a rebase or a conflict resolution, rather than for review.
const CONFLICTED = new Set(["conflict", "need_rebase"]);

// Skipped and manual jobs have not run, so they say nothing about the preview.
const NOT_RUN = new Set(["skipped", "manual"]);

// Every status not listed has not finished yet.
const FINISHED: Record<string, CommitCheck["state"]> = {
  success: "success",
  failed: "failure",
  canceled: "failure",
};

const summarize = (mr: MergeRequest): ChangeRequestSummary => ({
  id: mr.iid,
  title: mr.title,
  url: mr.web_url,
});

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
    this.lfsRemote = gitlabLfs(config.instanceUrl, config.project, token);
  }

  /** The `projects/<id>` prefix every call repeats; the id is a path, so it is encoded whole. */
  private get project(): string {
    return `projects/${encodeURIComponent(this.config.project)}`;
  }

  private branchPath(branch: string): string {
    return `${this.project}/repository/branches/${encodeURIComponent(branch)}`;
  }

  protected get defaultBranch(): string {
    return this.config.branch;
  }

  protected async checkBranchExists(branch: string): Promise<boolean> {
    return exists(this.api.send({ path: this.branchPath(branch) }));
  }

  /**
   * GitLab pages this endpoint and reports the next page in a header, so a
   * repository larger than one page would otherwise be listed down to its first
   * hundred files. A path that does not exist answers 404 rather than nothing.
   */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    const files: TreeFile[] = [];
    let page = "1";

    while (page) {
      const response = await found(
        this.api.send({
          path: `${this.project}/repository/tree`,
          query: { path, ref, recursive, per_page: 100, page },
        }),
      );

      if (!response) return files;

      const items = treeSchema.parse(await response.json());

      files.push(
        ...items
          .filter((item) => item.type === "blob")
          .map((item) => ({ path: item.path, version: item.id })),
      );
      page = response.headers.get("x-next-page") ?? "";
    }

    return files;
  }

  /** A repository file's own bytes. GitLab encodes the whole path as one segment. */
  private filePath(path: string): string {
    return `${this.project}/repository/files/${encodeURIComponent(path)}`;
  }

  /**
   * The JSON form rather than `/raw`: it carries `last_commit_id` beside the
   * bytes, so a read costs one request and still knows what state it saw.
   */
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

  /**
   * The commit that last changed `path`, read off a HEAD request, or undefined
   * where the ref holds no such file. It is also what `last_commit_id` compares.
   */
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

  /** The tree alone, which names every file but none of their sizes. */
  protected override async listPaths(): Promise<MediaFile[]> {
    return this.mediaFiles(await this.listTree(this.mediaDirectory));
  }

  async listMedia(): Promise<MediaFile[]> {
    const files = await this.listPaths();
    const repoPath = (file: MediaFile): string => join(this.mediaDirectory, file.path);
    const sizes = await this.blobSizes(files.map(repoPath));

    return files.map((file) => ({ ...file, size: sizes.get(repoPath(file)) ?? 0 }));
  }

  /**
   * One batched blob lookup of the paths asked about, rather than the tree walk
   * of the whole library a listing is, which GitLab pages a hundred at a time.
   */
  override async existingMedia(paths: readonly string[]): Promise<Set<string>> {
    const valid = paths.filter(
      (path) => libraryPathError(path, this.options.library.extensions) == null,
    );

    if (valid.length === 0) return new Set();

    const sizes = await this.blobSizes(valid.map((path) => join(this.mediaDirectory, path)));

    return new Set(valid.filter((path) => sizes.has(join(this.mediaDirectory, path))));
  }

  /** The size of each blob at `paths`, batched, since a size is what an upload limit is checked against. */
  private async blobSizes(paths: string[]): Promise<Map<string, number>> {
    const ref = await this.readRef();
    const batches = await Promise.all(
      chunked(paths, BLOB_BATCH).map(async (batch) => {
        const { data, errors } = blobSizesSchema.parse(
          await this.graphql.json({
            path: "",
            method: "POST",
            body: {
              query: BLOB_SIZES,
              variables: {
                project: this.config.project,
                ref,
                paths: batch,
              },
            },
          }),
        );

        if (errors?.length) throw new Error(`GitLab: ${errors.map((e) => e.message).join(", ")}`);

        // Null for a project the token cannot read, which is not one without files.
        if (!data?.project) {
          throw new Error(
            `GitLab: project "${this.config.project}" is not readable with this token.`,
          );
        }

        return data.project.repository.blobs.nodes;
      }),
    );

    return new Map(batches.flat().map((blob) => [blob.path, blob.rawSize ?? blob.size]));
  }

  protected async commitFile(
    path: string,
    content: string,
    message: string,
    precondition?: Precondition,
  ): Promise<string | undefined> {
    return this.commitUpsert(path, content, message, undefined, precondition);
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
      message,
    );
  }

  protected async commitMedia(
    repoPath: string,
    bytes: Uint8Array<ArrayBuffer>,
    overwrite: boolean,
  ): Promise<void> {
    // GitLab spells create and replace as different actions. An upload that
    // did not request replacement must use create even if the listing was stale.
    await this.commitUpsert(
      repoPath,
      bytes.toBase64(),
      `Upload ${repoPath}`,
      "base64",
      overwrite ? undefined : { absent: true },
    );
  }

  /**
   * GitLab has no pre-signed download URL, so the bytes travel through this
   * server, streamed and relayed through {@link fetchRange} exactly as GitHub's
   * are when the route proxies its download URL. `lfs` has an LFS file answered
   * with its object rather than its pointer, and is ignored for any other.
   */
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
      // Read off the response rather than asked for: GitLab documents this
      // header on the file endpoints, and where it is absent, as it is for an
      // LFS object, the route simply falls back to the short cache.
      version: headers.get("x-gitlab-blob-id") ?? undefined,
    };
  }

  // A move without content keeps the file's own.
  protected async commitFiles(writes: readonly FileWrite[], message: string): Promise<void> {
    await this.commit(
      writes.map(({ path, content, from, version }) => ({
        action: from === undefined ? "update" : "move",
        file_path: path,
        content,
        previous_path: from,
        last_commit_id: version,
      })),
      message,
    );
  }

  protected async doUpdate(branch: string, message: string): Promise<void> {
    // GitLab has no direct branch-to-branch merge endpoint, so a transient MR
    // from default into the draft is opened and accepted. One with nothing to merge is refused.
    if ((await this.computeBehind(branch)) === 0) return;

    const { iid } = await this.openSyncRequest(branch);

    try {
      await this.acceptMergeRequest(iid, { merge_commit_message: message });
    } catch (err) {
      // Closed rather than deleted, which only an owner may, so the next update opens a fresh one.
      await this.closeChangeRequest(iid).catch(() => undefined);

      throw err;
    }
  }

  /** The transient MR of an update, or the one a concurrent update opened, which GitLab answers a second one with 409. */
  private async openSyncRequest(branch: string): Promise<MergeRequest> {
    try {
      return await this.createMergeRequest(
        this.config.branch,
        branch,
        `Sync ${this.config.branch} into ${branch}`,
        "Auto-merge from Astronaut CMS update.",
      );
    } catch (err) {
      const open =
        getErrorStatus(err) === 409 && (await this.openMergeRequest(this.defaultBranch, branch));

      if (open) return open;

      throw err;
    }
  }

  private async compare(from: string, to: string) {
    return this.api.json<{
      compare_timeout: boolean;
      commits?: unknown[];
      commit?: { id: string } | null;
      diffs?: Array<{
        new_path: string;
        old_path: string;
        new_file: boolean;
        deleted_file: boolean;
        renamed_file: boolean;
        diff?: string;
      }>;
    }>({ path: `${this.project}/repository/compare`, query: { from, to } });
  }

  protected async diffAgainstDefault(ref: string): Promise<FileChange[]> {
    const cmp = await this.compare(this.config.branch, ref);

    if (cmp.compare_timeout || !Array.isArray(cmp.diffs)) throw incompleteComparison();

    return cmp.diffs.map((diff) => ({
      path: diff.new_path,
      kind: diff.new_file
        ? "added"
        : diff.deleted_file
          ? "deleted"
          : diff.renamed_file
            ? "renamed"
            : "modified",
      previousPath: diff.renamed_file ? diff.old_path : undefined,
      patch: diff.diff || undefined,
      // GitLab names no blob per file, so a file without a diff is pinned to the
      // branch head instead and counts as changed by any later commit.
      version: diff.diff ? undefined : cmp.commit?.id,
    }));
  }

  protected async computeBehind(branch: string): Promise<number> {
    const { commits } = await this.compare(branch, this.config.branch);

    if (!Array.isArray(commits)) throw incompleteComparison();

    return commits.length;
  }

  // An empty commit needs GitLab 18.8, which added `allow_empty`.
  protected async readHead(branch: string): Promise<BranchHead> {
    const { commit } = await this.api.json<{
      commit: { id: string; message: string; committed_date: string };
    }>({ path: this.branchPath(branch) });

    return {
      sha: commit.id,
      message: commit.message,
      date: Date.parse(commit.committed_date),
      commitEmpty: async (message) => {
        await this.api.run({
          path: `${this.project}/repository/commits`,
          method: "POST",
          body: { branch, commit_message: message, actions: [], allow_empty: true },
        });
      },
    };
  }

  // The statuses endpoint takes a commit, not a branch, so the head is read first.
  protected async readChecks(branch: string): Promise<{ head: BranchHead; checks: CommitCheck[] }> {
    const head = await this.readHead(branch);
    const statuses = await this.api.json<CommitStatus[]>({
      path: `${this.project}/repository/commits/${head.sha}/statuses`,
      query: { per_page: 100 },
    });

    return {
      head,
      checks: statuses
        .filter(({ status }) => !NOT_RUN.has(status))
        .map(({ name, status, target_url }) => ({
          name,
          state: FINISHED[status] ?? "pending",
          url: target_url ?? undefined,
        })),
    };
  }

  protected async findOpenChangeRequest(branch: string): Promise<ChangeRequestSummary | null> {
    const first = await this.openMergeRequest(branch, this.defaultBranch);

    return first ? summarize(first) : null;
  }

  private async openMergeRequest(
    source: string,
    target: string,
  ): Promise<MergeRequest | undefined> {
    const requests = await this.api.json<MergeRequest[]>({
      path: `${this.project}/merge_requests`,
      query: { source_branch: source, target_branch: target, state: "opened" },
    });

    return requests.find(
      (mr) =>
        mr.source_branch === source &&
        mr.target_branch === target &&
        mr.source_project_id != null &&
        mr.source_project_id === mr.target_project_id,
    );
  }

  private async createMergeRequest(
    source: string,
    target: string,
    title: string,
    description: string,
  ): Promise<MergeRequest> {
    return this.api.json<MergeRequest>({
      path: `${this.project}/merge_requests`,
      method: "POST",
      body: { source_branch: source, target_branch: target, title, description },
    });
  }

  protected async createChangeRequest(branch: string): Promise<ChangeRequestSummary> {
    return summarize(
      await this.createMergeRequest(
        branch,
        this.config.branch,
        this.changeRequestTitle(branch),
        this.changeRequestBody(branch),
      ),
    );
  }

  protected async closeChangeRequest(id: number): Promise<void> {
    await this.api.run({
      path: `${this.project}/merge_requests/${id}`,
      method: "PUT",
      body: { state_event: "close" },
    });
  }

  protected async acceptChangeRequest(request: ChangeRequestSummary, head: string): Promise<void> {
    await this.acceptMergeRequest(request.id, {
      squash: true,
      should_remove_source_branch: true,
      squash_commit_message: request.title,
      sha: head,
    });
  }

  protected async deleteUserBranch(branch: string): Promise<void> {
    await this.api.run({
      path: this.branchPath(branch),
      method: "DELETE",
    });
  }

  private async commitUpsert(
    path: string,
    content: string,
    message: string,
    encoding?: "base64",
    precondition?: Precondition,
  ): Promise<string | undefined> {
    // GitLab's commit API distinguishes create from update, so an upsert has to
    // know whether the file is already there on the ref it is branching from.
    // The precondition answers that on its own wherever it has one: a version
    // can only have come from reading the file, and requiring absence is the
    // create. Only a write with neither pays for the probe.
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
          content,
          encoding,
          // Only on an update: a create has no prior state to have moved on, and
          // GitLab rejects the field outright when the file is not there.
          ...(present && version !== undefined && { last_commit_id: version }),
        },
      ],
      message,
    );
  }

  /** One commit of every action, refused whole where any of their preconditions fails. */
  private async commit(actions: CommitAction[], message: string): Promise<string | undefined> {
    const branchExists = await this.branchExists();

    let created: { id?: string };
    try {
      created = await this.api.json<{ id?: string }>({
        path: `${this.project}/repository/commits`,
        method: "POST",
        body: {
          branch: this.branch,
          commit_message: this.draftMessage(message),
          actions,
          ...(branchExists ? {} : { start_branch: this.config.branch }),
        },
        upload: actions.some((action) => action.encoding === "base64"),
      });
    } catch (err) {
      const refused = getErrorStatus(err) === 400 ? await this.refusal(actions) : undefined;

      throw refused ?? err;
    }

    if (!branchExists) this.markBranchExists(true);

    // The commit that just landed, which is what `last_commit_id` for this file
    // now is, so the editor that wrote it can write again without re-reading.
    return created.id;
  }

  /** Why the first action whose precondition no longer holds is refused, if one is. */
  private async refusal(actions: CommitAction[]): Promise<Error | undefined> {
    const refusals = await Promise.all(actions.map((action) => this.actionRefusal(action)));

    return refusals.find(Boolean);
  }

  /**
   * Why an action's precondition no longer holds, if it does not. GitLab answers both a stale
   * `last_commit_id` and an occupied path with a 400, so the files are looked at again.
   */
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

  private async acceptMergeRequest(iid: number, options: Record<string, unknown>): Promise<void> {
    try {
      await this.api.run({
        path: `${this.project}/merge_requests/${iid}/merge`,
        method: "PUT",
        body: options,
      });
    } catch (err) {
      // Only a merge pinned to a `sha` is refused with 409, for a head that moved.
      if (getErrorStatus(err) === 409) throw changedAfterReview();

      // The detailed merge status is GitLab's canonical conflict signal.
      const mr = await this.api
        .json<MergeRequest>({ path: `${this.project}/merge_requests/${iid}` })
        .catch(() => null);

      if (mr?.detailed_merge_status && CONFLICTED.has(mr.detailed_merge_status)) {
        throw new MergeConflictError(mr.merge_error ?? undefined);
      }

      throw err;
    }
  }
}
