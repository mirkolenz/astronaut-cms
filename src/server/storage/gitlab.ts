import { join } from "pathe";
import { z } from "astro/zod";
import type { CommitCheck, FileChange, MediaFile, ReviewFile } from "@/shared/types";
import { libraryPathError } from "@/shared/validation";
import {
  BranchedStorage,
  changedAfterReview,
  incompleteComparison,
  compareReviewTrees,
  MAX_REVIEW_BYTES,
  fromBase64,
  memoized,
  PUBLISH_TITLE,
  reviewFile,
  type ReviewObject,
  type BranchHead,
  type Revision,
  type DraftComparison,
  type BranchOptions,
  type FileWrite,
  type StorageOptions,
  type TreeFile,
} from "@/server/storage/base";
import type { MediaContent, Precondition, VersionedContent } from "@/server/storage/types";
import { StaleWriteError, found, getErrorStatus } from "@/server/storage/types";
import { ApiClient } from "@/server/storage/api";
import { chunked } from "@/server/parallel";
import { gitlabLfs, type LfsRemote } from "@/server/lfs";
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
  action: "create" | "update" | "delete" | "move" | "chmod";
  file_path: string;
  content?: string;
  encoding?: "text" | "base64";
  previous_path?: string;
  execute_filemode?: boolean;
  /**
   * The commit the edit was based on. GitLab refuses the whole commit when the
   * file has moved on since, which is the precondition this backend enforces
   * with; it is also what `last_commit_id` on a read reports.
   */
  last_commit_id?: string;
}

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
}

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
  private readonly snapshots = new Map<string, Promise<Map<string, ReviewObject>>>();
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
  private async lastCommitOf(path: string, ref?: string): Promise<string | undefined> {
    const response = await found(
      this.api.send({
        path: this.filePath(path),
        method: "HEAD",
        query: { ref: ref ?? (await this.readRef()) },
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

  protected doUpdate(message: string): Promise<void> {
    return this.merge(this.defaultBranch, this.branch, message, {
      merge_commit_message: message,
    });
  }

  // GitLab removes the source branch as part of the merge.
  protected mergeIntoDefault(revision: Revision): Promise<void> {
    return this.merge(
      this.branch,
      this.defaultBranch,
      PUBLISH_TITLE,
      { squash: true, squash_commit_message: PUBLISH_TITLE, should_remove_source_branch: true },
      revision,
    );
  }

  /**
   * Merges `source` into `target` through a merge request. A request opened for an
   * update goes with its failed merge, a publication's stays open for an approval.
   */
  private async merge(
    source: string,
    target: string,
    title: string,
    options: Record<string, unknown>,
    revision?: Revision,
  ): Promise<void> {
    const path = `${this.project}/merge_requests`;
    const branches = { source_branch: source, target_branch: target };
    const requests = await this.api.json<MergeRequest[]>({
      path,
      query: { ...branches, state: "opened" },
    });
    // The branch pair is what identifies it, an editable title says nothing.
    const request =
      requests.find(
        (mr) =>
          mr.source_branch === source &&
          mr.target_branch === target &&
          mr.source_project_id != null &&
          mr.source_project_id === mr.target_project_id,
      ) ??
      (await this.api.json<MergeRequest>({
        path,
        method: "POST",
        body: { ...branches, title },
      }));
    const url = `${path}/${request.iid}`;

    try {
      await this.api.run({
        path: `${url}/merge`,
        method: "PUT",
        body: { sha: revision?.sha ?? request.sha, ...options },
      });
    } catch (error) {
      const failed = await this.api.json<MergeRequest>({ path: url }).catch(() => undefined);

      if (!revision) {
        await this.api
          .run({ path: url, method: "PUT", body: { state_event: "close" } })
          .catch(() => undefined);
      }

      throw await this.mergeRefusal(
        error,
        failed?.detailed_merge_status,
        revision ?? { sha: request.sha, date: 0 },
      );
    }
  }

  protected async changeFile(path: string, ref: string): Promise<ReviewFile> {
    const url = joinUrl(
      this.config.instanceUrl,
      `${encodeKeyPath(this.config.project)}/-/blob/${ref}/${encodeKeyPath(path)}`,
    );
    const file = await found(
      this.api.send({
        path: this.filePath(path),
        method: "HEAD",
        query: { ref },
      }),
    );

    const size = Number(file?.headers.get("x-gitlab-size") ?? "Infinity");

    if (!Number.isSafeInteger(size) || size > MAX_REVIEW_BYTES) {
      return { url, size: Number.isSafeInteger(size) ? size : undefined };
    }

    const bytes = await (
      await this.api.send({
        path: `${this.filePath(path)}/raw`,
        query: { ref },
      })
    ).bytes();

    return reviewFile(bytes, url);
  }

  protected async compareDraft(ref: string, verify: boolean): Promise<DraftComparison> {
    const { id: base } = await this.api.json<{ id: string }>({
      path: `${this.project}/repository/merge_base`,
      query: { "refs[]": [this.defaultBranch, ref] },
    });

    if (!base) throw incompleteComparison();

    const { compare_timeout, diffs } = await this.api.json<{
      compare_timeout: boolean;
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

    if (!verify && !compare_timeout) return { base, changes: reported };

    // GitLab can silently cap the file list. Only a complete tree comparison may authorize a write.
    const [before, after] = await Promise.all([this.reviewObjects(base), this.reviewObjects(ref)]);
    const changes = compareReviewTrees(before, after, reported);

    if (!compare_timeout && changes.length !== reported.length) throw incompleteComparison();

    return { base, changes };
  }

  private reviewObjects(ref: string): Promise<Map<string, ReviewObject>> {
    return memoized(this.snapshots, ref, async () => {
      type Item = ReviewObject & { path: string; type: string };
      const items = await this.api.pages<Item[], Item>(
        { path: `${this.project}/repository/tree`, query: { ref, recursive: true } },
        (page) => page,
      );

      if (items.some((item) => !item.id || !item.mode)) throw incompleteComparison();

      return new Map(items.filter(({ type }) => type !== "tree").map((item) => [item.path, item]));
    });
  }

  protected async deleteBranch(): Promise<void> {
    try {
      await this.api.run({ path: this.branchPath(this.branch), method: "DELETE" });
    } catch (err) {
      if (getErrorStatus(err) !== 404) throw err;
    }
  }

  // An empty commit needs GitLab 18.8, which added `allow_empty`.
  protected async readHead(branch: string): Promise<BranchHead> {
    const { commit } = await this.api.json<{
      commit: { id: string; message: string; committed_date: string; parent_ids?: string[] };
    }>({ path: this.branchPath(branch) });
    const parent = commit.parent_ids?.length === 1 ? commit.parent_ids[0] : undefined;

    return {
      sha: commit.id,
      message: commit.message,
      date: Date.parse(commit.committed_date),
      parent,
      isEmpty: async () =>
        !!parent &&
        (
          await this.api.json<unknown[]>({
            path: `${this.project}/repository/commits/${commit.id}/diff`,
          })
        ).length === 0,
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
  private async commit(
    actions: CommitAction[],
    message: string,
    reviewed?: BranchHead,
  ): Promise<string | undefined> {
    const head = reviewed?.sha ?? (await this.writeHead());

    let created: { id?: string };
    try {
      created = await this.api.json<{ id?: string }>({
        path: `${this.project}/repository/commits`,
        method: "POST",
        body: {
          branch: this.branch,
          commit_message: this.draftMessage(message),
          actions,
          ...(head ? {} : { start_branch: this.defaultBranch }),
        },
        upload: actions.some((action) => action.encoding === "base64"),
      });
    } catch (err) {
      const status = getErrorStatus(err);

      if (reviewed && (status === 400 || status === 409)) throw changedAfterReview();

      const refused = status === 400 ? await this.refusal(actions) : undefined;

      throw refused ?? err;
    }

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
}
