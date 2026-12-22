/**
 * Parsing an `owner/repo` pair, which both the build (resolving the config) and
 * the server (calling the API) need. It lives here rather than beside either of
 * them because an import in the other direction drags a runtime module into the
 * Astro config, where the CMS's virtual modules do not exist yet.
 */
/** Where a GitLab backend points when the deployment does not host its own. */
export const GITLAB_CLOUD = "https://gitlab.com";

export function parseRepo(repo: string): { owner: string; repo: string } {
  const parts = repo.split("/");
  const [owner, name] = parts;

  if (parts.length !== 2 || !owner || !name) {
    throw new Error(`Invalid GitHub repo: ${repo}`);
  }

  return { owner, repo: name };
}

/** A git object id, SHA-1 or SHA-256. */
export const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What every draft branch is named under, the editor's login following. */
export const DRAFT_PREFIX = "cms/";

export const draftBranch = (login: string): string => `${DRAFT_PREFIX}${login}`;
