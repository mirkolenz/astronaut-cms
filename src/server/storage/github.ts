import { basename, dirname } from "pathe";
import type { ChangeKind, CommitCheck, FileChange, MediaFile, ReviewFile } from "@/shared/types";
import {
  BranchedStorage,
  incompleteComparison,
  compareReviewTrees,
  MAX_REVIEW_BYTES,
  base64Text,
  fromBase64,
  reviewFile,
  type BranchHead,
  type DraftComparison,
  type Revision,
  type BranchOptions,
  type FileWrite,
  type ReviewObject,
  type StorageOptions,
  type TreeFile,
  PUBLISH_TITLE,
} from "@/server/storage/base";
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

const FILE_STATUS: Record<string, ChangeKind> = {
  added: "added",
  removed: "deleted",
  renamed: "renamed",
  copied: "added",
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

/** A changed file from the compare API. */
interface ChangedFile {
  filename: string;
  status: string;
  previous_filename?: string;
}

interface Comparison {
  behind_by: number;
  merge_base_commit: { sha: string };
  files?: ChangedFile[];
}

interface TreeObject {
  type: string;
  path: string;
  mode: string;
  size?: number;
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
  size?: number;
}

interface PullRequest {
  number: number;
  title: string;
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

  private async tree(
    path: string,
    ref: string,
    recursive: boolean,
    complete = false,
  ): Promise<TreeObject[]> {
    const listing = await found(
      this.api.json<{
        tree: TreeObject[];
        truncated?: boolean;
      }>({
        path: `${this.repo}/git/trees/${encodeKeyPath(ref)}${path ? `:${encodeKeyPath(path)}` : ""}`,
        // Any value asks for the recursive tree, so the parameter is left out without it.
        ...(recursive && { query: { recursive: 1 } }),
      }),
    );

    if (!listing && complete) throw incompleteComparison();

    if (listing?.truncated) {
      if (recursive && complete) return this.walkReviewTree(ref);

      throw new Error(`GitHub returned an incomplete tree of "${path}".`);
    }

    return listing?.tree ?? [];
  }

  /** GitHub caps recursive trees. Read their subtrees individually for a complete comparison. */
  private async walkReviewTree(ref: string): Promise<TreeObject[]> {
    const objects: TreeObject[] = [];
    const pending = [{ ref, parent: "" }];

    while (pending.length) {
      const current = pending.pop()!;

      for (const object of await this.tree("", current.ref, false, true)) {
        const path = `${current.parent}${object.path}`;

        if (object.type === "tree") pending.push({ ref: object.sha, parent: `${path}/` });
        else objects.push({ ...object, path });
      }
    }

    return objects;
  }

  /** The tree at `ref:path`, which names a subtree directly, so only the roots asked for are listed. */
  protected async walkTree(path: string, ref: string, recursive: boolean): Promise<TreeFile[]> {
    return (await this.tree(path, ref, recursive))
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
    const directory = dirname(path);
    const items = await this.tree(directory === "." ? "" : directory, ref, false);
    const item = items.find((object) => object.path === basename(path));

    if (!item || item.type !== "blob" || (item.size ?? 0) > MAX_REVIEW_BYTES) {
      return { url, size: item?.size };
    }

    const { content, encoding } = await this.api.json<{ content: string; encoding: string }>({
      path: `${this.repo}/git/blobs/${item.sha}`,
    });

    return encoding === "base64"
      ? reviewFile(Uint8Array.fromBase64(content), url)
      : { url, size: item.size };
  }

  protected async compareDraft(ref: string): Promise<DraftComparison> {
    const { behind_by, merge_base_commit, files } = await this.api.json<Comparison>({
      path: `${this.repo}/compare/${encodeKeyPath(this.defaultBranch)}...${encodeKeyPath(ref)}`,
    });
    const base = merge_base_commit?.sha;

    if (!base || !Array.isArray(files) || !Number.isSafeInteger(behind_by) || behind_by < 0) {
      throw incompleteComparison();
    }

    const behind = behind_by > 0;
    const changes = files.map(toFileChange);

    if (files.length < COMPARE_FILE_LIMIT) return { base, changes, behind };

    const [before, after] = await Promise.all([this.objects(base), this.objects(ref)]);

    return { base, behind, changes: compareReviewTrees(before, after, changes) };
  }

  private async objects(commit: string): Promise<Map<string, ReviewObject>> {
    return new Map(
      (await this.tree("", commit, true, true))
        .filter(({ type }) => type !== "tree")
        .map(({ path, sha, mode }) => [path, { id: sha, mode }]),
    );
  }

  protected async deleteBranch(): Promise<void> {
    try {
      await this.api.run({
        path: `${this.repo}/git/refs/heads/${encodeKeyPath(this.branch)}`,
        method: "DELETE",
      });
    } catch (err) {
      // Gone already, as a repository that deletes merged branches does itself.
      if (getErrorStatus(err) !== 422 && getErrorStatus(err) !== 404) throw err;
    }
  }

  // The branch rather than its commit, which would list the commit's files and patches.
  protected async readHead(branch: string): Promise<BranchHead> {
    const { commit: head } = await this.api.json<{
      commit: {
        sha: string;
        parents?: Array<{ sha: string }>;
        commit: { message: string; tree: { sha: string }; committer: { date: string } };
      };
    }>({ path: `${this.repo}/branches/${encodeKeyPath(branch)}` });
    const parent = head.parents?.length === 1 ? head.parents[0]?.sha : undefined;

    return {
      sha: head.sha,
      message: head.commit.message,
      date: Date.parse(head.commit.committer.date),
      parent,
      isEmpty: async () => !!parent && (await this.commitTreeSha(parent)) === head.commit.tree.sha,
      commitEmpty: async (message) => {
        const sha = await this.commitOnTree(message, head.commit.tree.sha, head.sha);

        await this.advanceBranch(sha);

        return sha;
      },
    };
  }

  private async commitTreeSha(sha: string): Promise<string> {
    const { tree } = await this.api.json<{ tree: { sha: string } }>({
      path: `${this.repo}/git/commits/${sha}`,
    });

    return tree.sha;
  }

  private async commitOnTree(message: string, tree: string, parent: string): Promise<string> {
    const { sha } = await this.api.json<{ sha: string }>({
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
      this.api.pages<CombinedStatus, CombinedStatus["statuses"][number]>(
        { path: `${this.repo}/commits/${ref}/status` },
        (page) => page.statuses,
      ),
      this.api.pages<CheckRuns, CheckRuns["check_runs"][number]>(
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

  protected async mergeIntoDefault(revision: Revision): Promise<void> {
    const pulls = await this.api.json<PullRequest[]>({
      path: `${this.repo}/pulls`,
      query: {
        state: "open",
        head: `${this.config.owner}:${this.branch}`,
        base: this.defaultBranch,
      },
    });
    // The branch pair is what identifies it, an editable title says nothing.
    const { number } =
      pulls.find(
        ({ head, base }) =>
          head.ref === this.branch &&
          base.ref === this.defaultBranch &&
          head.repo?.id === base.repo.id,
      ) ??
      (await this.api.json<PullRequest>({
        path: `${this.repo}/pulls`,
        method: "POST",
        body: { title: PUBLISH_TITLE, head: this.branch, base: this.defaultBranch },
      }));
    const path = `${this.repo}/pulls/${number}`;

    try {
      await this.api.run({
        path: `${path}/merge`,
        method: "PUT",
        // Its own message, since GitHub's default lists the branch's commits and
        // with them the build marker, which would skip the deploy of the site.
        body: {
          merge_method: "squash",
          commit_title: `${PUBLISH_TITLE} (#${number})`,
          commit_message: "Published with Astronaut CMS.",
          sha: revision.sha,
        },
      });
    } catch (error) {
      const pull = await this.api
        .json<{ mergeable_state?: string }>({ path })
        .catch(() => undefined);

      throw await this.mergeRefusal(error, pull?.mergeable_state, revision);
    }

    // Published already, so a branch left behind is no failure of the editor's.
    await this.deleteBranch().catch((error: unknown) => {
      console.warn("[astronaut-cms] The published draft branch was not deleted:", error);
    });
  }

  private async createRef(sha: string): Promise<void> {
    await this.api.run({
      path: `${this.repo}/git/refs`,
      method: "POST",
      body: { ref: `refs/heads/${this.branch}`, sha },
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
    const [blob, parent] = await Promise.all([
      this.api.json<{ sha: string }>({
        path: `${this.repo}/git/blobs`,
        method: "POST",
        body: { content, encoding },
        upload: encoding === "base64",
      }),
      this.parent(),
    ]);

    await this.commitTree(
      [blobEntry(path, blob.sha)],
      message,
      parent,
      preconditionsFor(path, precondition),
    );

    // The blob that was just committed, which is exactly what a read of this
    // path would now report as its version.
    return blob.sha;
  }

  /** The commit the next one builds on: the draft branch's tip, or the default branch's. */
  private async parent() {
    const sha = await this.writeHead();

    if (sha) return { sha, create: false };

    const { object } = await this.api.json<{ object: { sha: string } }>({
      path: `${this.repo}/git/ref/heads/${encodeKeyPath(this.defaultBranch)}`,
    });

    return { sha: object.sha, create: true };
  }

  /**
   * The commit every write comes down to, its preconditions checked on its parent
   * and the ref moved without `force`, so a branch that moved is rebuilt on its new tip.
   */
  private async commitTree(
    treeEntries: TreeEntry[],
    message: string,
    knownParent?: { sha: string; create: boolean },
    preconditions: PathPrecondition[] = [],
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const parent = attempt === 1 && knownParent ? knownParent : await this.parent();
      const sha = await this.createCommit(treeEntries, message, parent.sha, preconditions);

      try {
        if (parent.create) await this.createRef(sha);
        else await this.advanceBranch(sha);

        return;
      } catch (err) {
        if (getErrorStatus(err) !== 422) throw err;

        // A branch that keeps moving under the write is one to read again.
        if (attempt >= COMMIT_ATTEMPTS) throw new StaleWriteError(this.branch);

        this.invalidate();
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
    const [checked, parentTree] = await Promise.all([
      Promise.all(
        preconditions.map(async (required) => ({
          ...required,
          actual: await this.blobShaAt(required.path, parentSha),
        })),
      ),
      this.commitTreeSha(parentSha),
    ]);
    const failed = checked.find(({ actual, precondition }) => !satisfies(actual, precondition));

    if (failed) throw failedPrecondition(failed.path, failed.precondition);

    const tree = await this.api.json<{ sha: string }>({
      path: `${this.repo}/git/trees`,
      method: "POST",
      body: { base_tree: parentTree, tree: treeEntries },
    });

    return this.commitOnTree(this.draftMessage(message), tree.sha, parentSha);
  }
}

/** One path's precondition in the shape `commitTree` checks, or nothing to check. */
const preconditionsFor = (path: string, precondition?: Precondition) =>
  precondition === undefined ? [] : [{ path, precondition }];

const toFileChange = (file: ChangedFile): FileChange => ({
  path: file.filename,
  kind: FILE_STATUS[file.status] ?? "modified",
  previousPath: file.previous_filename,
});
