import type { ChangeKind, CommitCheck, FileChange, MediaFile } from "@/shared/types";
import {
  BranchedStorage,
  changedAfterReview,
  incompleteComparison,
  base64Text,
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
  failedPrecondition,
  satisfies,
  versioned,
} from "@/server/storage/types";
import { ApiClient } from "@/server/storage/api";
import { githubLfs, MAX_POINTER_SIZE, type LfsRemote } from "@/server/lfs";
import { encodeKeyPath } from "@/shared/media";
import type { ByteRange } from "@/shared/http";

const GITHUB_API = "https://api.github.com";

interface GitHubConfig extends BranchOptions {
  owner: string;
  repo: string;
  branch: string;
}

/** The GitHub API as the CMS addresses it, with the caller's token attached. */
export function githubClient(token: string): ApiClient {
  return new ApiClient(GITHUB_API, {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    // Required by the API; browsers override it with their own, which is also accepted.
    "user-agent": "astronaut-cms",
  });
}

/** One entry of a commit's tree, a blob by its hash or its content. A null `sha` deletes the path. */
interface TreeEntry {
  path: string;
  mode: "100644";
  type: "blob";
  sha?: string | null;
  content?: string;
}

/** A regular file at `path` in a commit's tree, or its deletion with a null `sha`. */
const blobEntry = (path: string, sha: string | null): TreeEntry => ({
  path,
  mode: "100644",
  type: "blob",
  sha,
});

/** A file at `path` holding `content`, which GitHub writes the blob of itself. */
const textEntry = (path: string, content: string): TreeEntry => ({
  path,
  mode: "100644",
  type: "blob",
  content,
});

/** What a commit requires of one path. */
interface PathPrecondition {
  path: string;
  precondition: Precondition;
}

// GitHub reports "copied" and "changed" alongside the familiar statuses; both
// read as an ordinary modification to a content editor.
const FILE_STATUS: Record<string, ChangeKind> = {
  added: "added",
  removed: "deleted",
  modified: "modified",
  renamed: "renamed",
  copied: "added",
  changed: "modified",
  unchanged: "modified",
};

// A completed check run's conclusion. A skipped one ran nothing and so says
// nothing about the preview, which is why it has no state.
const CONCLUSION_STATE: Record<string, CommitCheck["state"]> = {
  success: "success",
  neutral: "success",
  failure: "failure",
  cancelled: "failure",
  timed_out: "failure",
  action_required: "failure",
  stale: "failure",
};

interface CombinedStatus {
  statuses: Array<{
    context: string;
    state: CommitCheck["state"] | "error";
    target_url: string | null;
  }>;
}

interface CheckRuns {
  check_runs: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    details_url: string | null;
  }>;
}

/** A changed file, as both the compare and the pull request files API report it. */
interface ChangedFile {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
  sha: string;
}

/** The compare API lists at most this many files, and stops there without saying so. */
const COMPARE_FILE_LIMIT = 300;

/** How often a commit is rebuilt on a draft branch that moved while it was being made. */
const COMMIT_ATTEMPTS = 3;

interface RepoFile {
  type: string;
  sha: string;
  content?: string;
  encoding?: string;
  download_url?: string | null;
}

interface PullRequest {
  number: number;
  title: string;
  html_url: string;
  head: { ref: string; repo: { id: number } | null };
  base: { ref: string; repo: { id: number } };
}

export class GitHubStorage extends BranchedStorage {
  private readonly config: GitHubConfig;
  private readonly api: ApiClient;
  protected readonly lfsRemote: LfsRemote;

  constructor(config: GitHubConfig, options: StorageOptions, token: string) {
    super(options, config);
    this.config = config;
    this.api = githubClient(token);
    this.lfsRemote = githubLfs(config.owner, config.repo, token);
  }

  /** The `repos/owner/repo` prefix every call repeats. */
  private get repo(): string {
    return `repos/${this.config.owner}/${this.config.repo}`;
  }

  protected get defaultBranch(): string {
    return this.config.branch;
  }

  protected async checkBranchExists(branch: string): Promise<boolean> {
    return exists(this.api.send({ path: `${this.repo}/git/ref/heads/${encodeKeyPath(branch)}` }));
  }

  /** The tree at `ref:path`, which names a subtree directly, so only the roots asked for are listed. */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    const listing = await found(
      this.api.json<{
        tree: Array<{ type: string; path: string; size?: number; sha: string }>;
        truncated?: boolean;
      }>({
        path: `${this.repo}/git/trees/${encodeKeyPath(ref)}${path ? `:${encodeKeyPath(path)}` : ""}`,
        // Any value asks for the recursive tree, so the parameter is left out without it.
        ...(recursive && { query: { recursive: 1 } }),
      }),
    );

    if (listing?.truncated) throw new Error(`GitHub returned an incomplete tree of "${path}".`);

    return (listing?.tree ?? [])
      .filter((item) => item.type === "blob")
      .map((item) => ({
        path: path ? `${path}/${item.path}` : item.path,
        size: item.size,
        version: item.sha,
      }));
  }

  /**
   * The contents API narrowed to the one file it was asked for. The `object`
   * media type is what raises the 1 MB ceiling to 100 MB and guarantees an
   * object rather than a directory array, so it is what a `download_url` needs.
   */
  private async getRepoFile(path: string, asObject = false, ref?: string): Promise<RepoFile> {
    const file = await this.api.json<RepoFile>({
      path: `${this.repo}/contents/${encodeKeyPath(path)}`,
      query: { ref: ref ?? (await this.readRef()) },
      ...(asObject && { accept: "application/vnd.github.object+json" }),
    });

    if (file.type !== "file") throw new Error(`Expected file at ${path}`);

    return file;
  }

  protected override async fetchFileContent(path: string): Promise<VersionedContent> {
    const file = await this.getRepoFile(path);

    if (file.encoding === "base64") {
      return { content: fromBase64(file.content ?? "", path), version: file.sha };
    }

    const blob = await this.api.json<{ content: string; encoding: string }>({
      path: `${this.repo}/git/blobs/${file.sha}`,
    });

    if (blob.encoding !== "base64") throw new Error(`Unsupported encoding for ${path}`);

    return { content: fromBase64(blob.content, path), version: file.sha };
  }

  /**
   * The blob hash at `path` on one commit, or undefined when it holds no such
   * file. Read against the commit the write will be based on rather than against
   * the branch, so what is checked and what is committed cannot be two different
   * states.
   */
  private async blobShaAt(path: string, ref: string): Promise<string | undefined> {
    return (await found(this.getRepoFile(path, false, ref)))?.sha;
  }

  async listMedia(): Promise<MediaFile[]> {
    return this.mediaFiles(await this.listTree(this.mediaDirectory));
  }

  protected async commitFile(
    path: string,
    content: string,
    message: string,
    precondition?: Precondition,
  ): Promise<string | undefined> {
    return this.commitBlob(path, content, "utf-8", message, precondition);
  }

  protected async removeFile(
    path: string,
    message: string,
    expectedVersion?: string,
  ): Promise<void> {
    await this.commitTree(
      [blobEntry(path, null)],
      message,
      undefined,
      preconditionsFor(path, versioned(expectedVersion)),
    );
  }

  protected async commitMedia(
    repoPath: string,
    bytes: Uint8Array<ArrayBuffer>,
    overwrite: boolean,
  ): Promise<void> {
    await this.commitBlob(
      repoPath,
      bytes.toBase64(),
      "base64",
      `Upload ${repoPath}`,
      overwrite ? undefined : { absent: true },
    );
  }

  /**
   * A repository file has no public URL. The contents API answers with a
   * `download_url` carrying its own short-lived token for a private repository,
   * which the route fetches the bytes from. The blob hash comes back from the
   * same call, so naming it costs nothing.
   *
   * An LFS file comes back as its pointer, which this call carries inline, and
   * is served from the LFS server instead.
   */
  protected async readRepoMedia(repoPath: string, range?: ByteRange): Promise<MediaContent> {
    const { download_url, sha, content } = await this.getRepoFile(repoPath, true);
    // Only content small enough to be a pointer is decoded, never an inline image.
    const object =
      content && content.length <= 2 * MAX_POINTER_SIZE
        ? await this.servePointer(base64Text(content), sha, range)
        : null;

    if (object) return object;

    if (!download_url) throw new Error(`No download URL for ${repoPath}`);

    return { download: download_url, version: sha };
  }

  protected async commitFiles(writes: readonly FileWrite[], message: string): Promise<void> {
    const planned = await Promise.all(writes.map((write) => this.planWrite(write)));

    await this.commitTree(
      planned.flatMap(({ entries }) => entries),
      message,
      undefined,
      planned.flatMap(({ preconditions }) => preconditions),
    );
  }

  /**
   * The tree entries of one write, and what it requires of the paths it touches.
   * A file moved as it is keeps its blob, whose hash is the version read where
   * the caller has one.
   */
  private async planWrite({ path, content, from, version }: FileWrite): Promise<{
    entries: TreeEntry[];
    preconditions: PathPrecondition[];
  }> {
    const source = from ?? path;
    const written =
      content === undefined
        ? blobEntry(
            path,
            version ?? (await this.listedVersion(source)) ?? (await this.getRepoFile(source)).sha,
          )
        : textEntry(path, content);
    const entries = [written, ...(from === undefined ? [] : [blobEntry(from, null)])];
    const preconditions = [
      ...preconditionsFor(source, versioned(version ?? written.sha ?? undefined)),
      ...(from === undefined ? [] : preconditionsFor(path, { absent: true })),
    ];

    return { entries, preconditions };
  }

  protected async doUpdate(branch: string, message: string): Promise<void> {
    try {
      await this.api.run({
        path: `${this.repo}/merges`,
        method: "POST",
        body: {
          base: branch,
          head: this.config.branch,
          commit_message: message,
        },
      });
    } catch (err) {
      if (getErrorStatus(err) === 409) throw new MergeConflictError();

      throw err;
    }
  }

  private async compare(ref: string) {
    return this.api.json<{
      behind_by: number;
      merge_base_commit: { sha: string };
      files?: ChangedFile[];
    }>({
      path: `${this.repo}/compare/${encodeKeyPath(this.config.branch)}...${encodeKeyPath(ref)}`,
    });
  }

  protected async computeBehind(branch: string): Promise<number> {
    const { behind_by: behind } = await this.compare(branch);

    if (!Number.isSafeInteger(behind) || behind < 0) throw incompleteComparison();

    return behind;
  }

  /**
   * The compare API, or past its file limit the merge base's and `ref`'s trees
   * compared blob by blob, with the patches of the files it did list.
   */
  protected async diffAgainstDefault(ref: string): Promise<FileChange[]> {
    const { merge_base_commit, files } = await this.compare(ref);

    if (!Array.isArray(files)) throw incompleteComparison();

    if (files.length < COMPARE_FILE_LIMIT) return files.map(toFileChange);

    const [base, head] = await Promise.all([this.blobs(merge_base_commit.sha), this.blobs(ref)]);
    const patches = new Map(files.map((file) => [file.filename, file.patch]));
    const change = (path: string, kind: ChangeKind, version?: string): FileChange => ({
      path,
      kind,
      patch: patches.get(path),
      version,
    });

    return [
      ...head
        .entries()
        .filter(([path, sha]) => base.get(path) !== sha)
        .map(([path, sha]) => change(path, base.has(path) ? "modified" : "added", sha)),
      ...base
        .entries()
        .filter(([path]) => !head.has(path))
        .map(([path, sha]) => change(path, "deleted", sha)),
    ];
  }

  /** Every file of a commit's tree, by path, with its blob hash. */
  private async blobs(commit: string): Promise<Map<string, string | undefined>> {
    return new Map(
      (await this.walkTree("", commit, true)).map((file) => [file.path, file.version]),
    );
  }

  // The branch rather than its commit, which would list the commit's files and patches.
  protected async readHead(branch: string): Promise<BranchHead> {
    const { commit: head } = await this.api.json<{
      commit: {
        sha: string;
        commit: { message: string; tree: { sha: string }; committer: { date: string } };
      };
    }>({ path: `${this.repo}/branches/${encodeKeyPath(branch)}` });

    return {
      sha: head.sha,
      message: head.commit.message,
      date: Date.parse(head.commit.committer.date),
      commitEmpty: async (message) => {
        const commit = await this.api.json<{ sha: string }>({
          path: `${this.repo}/git/commits`,
          method: "POST",
          body: { message, tree: head.commit.tree.sha, parents: [head.sha] },
        });

        await this.advanceBranch(commit.sha);
      },
    };
  }

  /** Moves the draft branch without `force`, so a commit that landed in between fails this one. */
  private async advanceBranch(sha: string): Promise<void> {
    await this.api.run({
      path: `${this.repo}/git/refs/heads/${encodeKeyPath(this.branch)}`,
      method: "PATCH",
      body: { sha },
    });
  }

  // Hosts report a deployment either way: Netlify and Vercel as commit statuses,
  // Cloudflare and GitHub Actions as check runs. Both take the branch, so all
  // three are read at once.
  protected async readChecks(branch: string): Promise<{ head: BranchHead; checks: CommitCheck[] }> {
    const ref = encodeURIComponent(branch);
    const [head, combined, runs] = await Promise.all([
      this.readHead(branch),
      this.api.json<CombinedStatus>({ path: `${this.repo}/commits/${ref}/status` }),
      this.api.json<CheckRuns>({
        path: `${this.repo}/commits/${ref}/check-runs`,
        query: { per_page: 100 },
      }),
    ]);

    // A status reports `error` for a failure of its own, which an editor cannot
    // tell apart from the failure of what it checks.
    const statuses = combined.statuses.map((status) => ({
      name: status.context,
      state: status.state === "error" ? ("failure" as const) : status.state,
      url: status.target_url ?? undefined,
    }));

    const checkRuns = runs.check_runs.flatMap((run) => {
      const state = run.status === "completed" ? CONCLUSION_STATE[run.conclusion ?? ""] : "pending";

      return state ? [{ name: run.name, state, url: run.details_url ?? undefined }] : [];
    });

    return { head, checks: [...statuses, ...checkRuns] };
  }

  protected async findOpenChangeRequest(branch: string): Promise<ChangeRequestSummary | null> {
    const pulls = await this.api.json<PullRequest[]>({
      path: `${this.repo}/pulls`,
      query: { state: "open", head: `${this.config.owner}:${branch}`, base: this.defaultBranch },
    });
    const first = pulls.find(
      ({ head, base }) =>
        head.ref === branch && base.ref === this.defaultBranch && head.repo?.id === base.repo.id,
    );

    return first ? summarize(first) : null;
  }

  protected async createChangeRequest(branch: string): Promise<ChangeRequestSummary> {
    return summarize(
      await this.api.json<PullRequest>({
        path: `${this.repo}/pulls`,
        method: "POST",
        body: {
          title: this.changeRequestTitle(branch),
          head: branch,
          base: this.config.branch,
          body: this.changeRequestBody(branch),
        },
      }),
    );
  }

  protected async closeChangeRequest(id: number): Promise<void> {
    await this.api.run({
      path: `${this.repo}/pulls/${id}`,
      method: "PATCH",
      body: { state: "closed" },
    });
  }

  protected async acceptChangeRequest(request: ChangeRequestSummary, head: string): Promise<void> {
    try {
      await this.api.run({
        path: `${this.repo}/pulls/${request.id}/merge`,
        method: "PUT",
        // Without a message, GitHub lists the branch's commits in it, and their
        // build marker would then skip the deploy of the default branch.
        body: {
          merge_method: "squash",
          commit_title: `${request.title} (#${request.id})`,
          commit_message: "Published with Astronaut CMS.",
          sha: head,
        },
      });
    } catch (err) {
      // A 409 is the head having moved. A 405 is any refusal, a conflict only where
      // the request says so, and otherwise a protection rule whose message is kept.
      if (getErrorStatus(err) === 409) throw changedAfterReview();

      const pull = await this.api
        .json<{ mergeable_state?: string }>({ path: `${this.repo}/pulls/${request.id}` })
        .catch(() => null);

      if (pull?.mergeable_state === "dirty") throw new MergeConflictError();

      throw err;
    }
  }

  protected async deleteUserBranch(branch: string): Promise<void> {
    await this.api.run({
      path: `${this.repo}/git/refs/heads/${encodeKeyPath(branch)}`,
      method: "DELETE",
    });
  }

  /**
   * A file's new content, uploaded as a blob and committed in one tree entry.
   * The upload and the parent lookup are independent, so they overlap: this is
   * the path every content save and every repository media upload takes.
   */
  private async commitBlob(
    path: string,
    content: string,
    encoding: "utf-8" | "base64",
    message: string,
    precondition?: Precondition,
  ): Promise<string> {
    const [blob, parentSha] = await Promise.all([
      this.api.json<{ sha: string }>({
        path: `${this.repo}/git/blobs`,
        method: "POST",
        body: { content, encoding },
        upload: encoding === "base64",
      }),
      this.parentSha(),
    ]);

    await this.commitTree(
      [blobEntry(path, blob.sha)],
      message,
      parentSha,
      preconditionsFor(path, precondition),
    );

    // The blob that was just committed, which is exactly what a read of this
    // path would now report as its version.
    return blob.sha;
  }

  /** The commit the next one builds on: the draft branch's tip, or the default branch's. */
  private async parentSha(): Promise<string> {
    const branchExists = await this.branchExists();
    const parent = await this.api.json<{ object: { sha: string } }>({
      path: `${this.repo}/git/ref/heads/${encodeKeyPath(branchExists ? this.branch : this.config.branch)}`,
    });

    return parent.object.sha;
  }

  /**
   * The commit every write comes down to, its preconditions checked on its parent
   * and the ref moved without `force`, so a branch that moved is rebuilt on its new tip.
   */
  private async commitTree(
    treeEntries: TreeEntry[],
    message: string,
    knownParent?: string,
    preconditions: PathPrecondition[] = [],
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const parentSha = attempt === 1 && knownParent ? knownParent : await this.parentSha();
      const sha = await this.createCommit(treeEntries, message, parentSha, preconditions);

      try {
        await this.moveBranch(sha);

        return;
      } catch (err) {
        if (getErrorStatus(err) !== 422) throw err;

        // A branch that keeps moving under the write is one to read again.
        if (attempt >= COMMIT_ATTEMPTS) throw new StaleWriteError(this.branch);

        // Either refusal, a non-fast-forward or a ref created in between, means the branch exists now.
        this.markBranchExists(true);
      }
    }
  }

  /** A commit of `treeEntries` on top of `parentSha`, made only where the preconditions hold there. */
  private async createCommit(
    treeEntries: TreeEntry[],
    message: string,
    parentSha: string,
    preconditions: PathPrecondition[],
  ): Promise<string> {
    const [checked, parentCommit] = await Promise.all([
      Promise.all(
        preconditions.map(async (required) => ({
          ...required,
          actual: await this.blobShaAt(required.path, parentSha),
        })),
      ),
      this.api.json<{ tree: { sha: string } }>({ path: `${this.repo}/git/commits/${parentSha}` }),
    ]);
    const failed = checked.find(({ actual, precondition }) => !satisfies(actual, precondition));

    if (failed) throw failedPrecondition(failed.path, failed.precondition);

    const tree = await this.api.json<{ sha: string }>({
      path: `${this.repo}/git/trees`,
      method: "POST",
      body: { base_tree: parentCommit.tree.sha, tree: treeEntries },
    });
    const commit = await this.api.json<{ sha: string }>({
      path: `${this.repo}/git/commits`,
      method: "POST",
      body: { message: this.draftMessage(message), tree: tree.sha, parents: [parentSha] },
    });

    return commit.sha;
  }

  /** Points the draft branch at `sha`, creating it with the first commit. */
  private async moveBranch(sha: string): Promise<void> {
    if (await this.branchExists()) {
      await this.advanceBranch(sha);

      return;
    }

    await this.api.run({
      path: `${this.repo}/git/refs`,
      method: "POST",
      body: { ref: `refs/heads/${this.branch}`, sha },
    });
    this.markBranchExists(true);
  }
}

/** One path's precondition in the shape `commitTree` checks, or nothing to check. */
const preconditionsFor = (path: string, precondition?: Precondition) =>
  precondition === undefined ? [] : [{ path, precondition }];

const toFileChange = (file: ChangedFile): FileChange => ({
  path: file.filename,
  kind: FILE_STATUS[file.status] ?? "modified",
  previousPath: file.previous_filename,
  patch: file.patch,
  version: file.sha,
});

const summarize = (pull: PullRequest): ChangeRequestSummary => ({
  id: pull.number,
  title: pull.title,
  url: pull.html_url,
});
