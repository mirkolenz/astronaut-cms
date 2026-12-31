/**
 * The server exchanges the authorization code and keeps the token in a sealed cookie.
 * Both providers run the authorization-code flow with PKCE, which binds a code to the browser that asked
 * for it and is the callback's whole CSRF defence. `state` carries the challenge so a callback is refused
 * before any code is spent.
 */
import { hash, randomBytes } from "node:crypto";
import { z } from "astro/zod";
import { GITHUB_CLIENT_SECRET_ENV, GITLAB_CLIENT_SECRET_ENV } from "@/shared/auth";
import { basicAuthorization } from "@/shared/http";
import { joinUrl } from "@/shared/url";
import { getSecret } from "astro:env/server";
import { ApiError, apiError, HttpError } from "@/server/errors";
import { editorIdentity, type EditorIdentity, type Session } from "@/server/session";
import { upstreamFetch } from "@/server/upstream";
import { GITHUB_API_VERSION, githubClient } from "@/server/storage/github";
import { gitlabClient, unknownProject } from "@/server/storage/gitlab";
import type { LfsHost } from "@/server/lfs";

/** GitLab access levels: 30 = Developer, the lowest that may push and open MRs. */
const MIN_GITLAB_ACCESS_LEVEL = 30;

/** What a login needs of the storage config. `astro dev` against the working tree has no provider. */
export type ProviderConfig = { clientId: string } & (
  | Extract<LfsHost, { type: "github" }>
  | (Extract<LfsHost, { type: "gitlab" }> & { scopes: string[] })
);

interface Endpoints {
  authorize: string;
  token: string;
}

const SECRET_ENV: Record<ProviderConfig["type"], string> = {
  github: GITHUB_CLIENT_SECRET_ENV,
  gitlab: GITLAB_CLIENT_SECRET_ENV,
};

function endpoints(config: ProviderConfig): Endpoints {
  if (config.type === "github") {
    return {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
    };
  }

  return {
    authorize: joinUrl(config.instanceUrl, "oauth/authorize"),
    token: joinUrl(config.instanceUrl, "oauth/token"),
  };
}

export class OAuthError extends Error {}

/** A sign-in by someone the provider knows but who may not write to the target. */
export class AccessDeniedError extends OAuthError {}

/** The OAuth client secret, which the session cookie's key is derived from. Missing, it names itself. */
export function clientSecret(config: ProviderConfig): string {
  const secretEnv = SECRET_ENV[config.type];
  const secret = getSecret(secretEnv);

  if (!secret) {
    throw new OAuthError(`Sign-in is not configured: set ${secretEnv} on the server.`);
  }

  return secret;
}

/** A fresh PKCE verifier: 32 random bytes, which encode to the 43 characters both providers accept. */
export function createVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** What a verifier proves, by `S256`, the only method either provider implements. */
export function challengeFor(verifier: string): string {
  return hash("sha256", verifier, "base64url");
}

/** Where the provider sends the editor to approve, for a given challenge. */
export function authorizationUrl(
  config: ProviderConfig,
  redirectUri: string,
  challenge: string,
  chooseAccount = false,
): string {
  const url = new URL(endpoints(config).authorize);

  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", challenge);

  if (config.type === "github") {
    // Permission comes from the app. This scope requests expiring user tokens.
    url.searchParams.set("scope", "offline_access");

    if (chooseAccount) url.searchParams.set("prompt", "select_account");
  } else if (config.scopes.length) {
    url.searchParams.set("scope", config.scopes.join(" "));
  }

  return url.href;
}

// GitHub answers a failed exchange with HTTP 200 and an `error` member, so the body decides.
const tokenSchema = z.object({
  access_token: z.string().min(1),
  // Any other kind of token would have to be sent another way.
  token_type: z.string().regex(/^bearer$/i),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  error: z.never().optional(),
});

const tokenErrorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

type TokenResponse = z.infer<typeof tokenSchema>;

/** What a provider says of a code or refresh token it does not take, the last two being GitHub's own. */
const REFUSED_GRANT = new Set(["invalid_grant", "bad_verification_code", "bad_refresh_token"]);

async function postToken(
  config: ProviderConfig,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    ...params,
    client_id: config.clientId,
    client_secret: clientSecret(config),
  });
  const response = await upstreamFetch(endpoints(config).token, {
    method: "POST",
    // Keep credentials at this endpoint even on Workers without redirect mode "error".
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    signal,
  });

  // A redirect, outage or rate limit says nothing about the grant.
  const { status } = response;

  if ((status >= 300 && status < 400) || status === 429 || status >= 500) {
    throw await apiError(response, "Sign-in");
  }

  const answer: unknown = await response.json().catch(() => null);
  const token = tokenSchema.safeParse(answer);

  if (response.ok && token.success) return token.data;

  const refusal = tokenErrorSchema.safeParse(answer).data;

  // Neither does an answer that is none of OAuth's, such as the page of a proxy or firewall.
  if (!refusal) throw new HttpError("Sign-in: the provider's answer is not readable.", "upstream");

  // Nor one about the CMS itself, such as a client secret that was changed there first.
  if (!REFUSED_GRANT.has(refusal.error)) {
    throw new HttpError(`Sign-in: the provider answered "${refusal.error}".`, "upstream");
  }

  throw new OAuthError(refusal.error_description ?? refusal.error);
}

function toSession(token: TokenResponse, editor: EditorIdentity, signedInAt: number): Session {
  return {
    ...editor,
    signedInAt,
    token: token.access_token,
    ...(token.refresh_token && { refreshToken: token.refresh_token }),
    ...(token.expires_in != null && { expiresAt: Date.now() + token.expires_in * 1000 }),
  };
}

/** Redeems the callback's code, then refuses an editor who cannot write to the target, revoking the token. */
export async function exchangeCode(
  config: ProviderConfig,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<Session> {
  const token = await postToken(config, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  try {
    const [editor] = await Promise.all([
      verifyAccess(config, token.access_token),
      config.type === "github" && requireGitHubApp(token.access_token),
    ]);
    const now = Date.now();

    return { ...toSession(token, editor, now), checkedAt: now };
  } catch (error) {
    await revokeToken(config, { token: token.access_token });

    throw error;
  }
}

/** Refuses the token of a classic OAuth App, which may not list the installations of a GitHub App. */
async function requireGitHubApp(token: string): Promise<void> {
  const installations = await optional(
    githubClient(token).json(z.object({ installations: z.array(z.unknown()) }), {
      path: "user/installations",
    }),
  );

  if (!installations) throw new OAuthError("GitHub sign-in needs a GitHub App.");
}

/**
 * A lapsed token replaced in place. The refresh token is a parameter since both providers rotate it,
 * so the caller has to keep two requests from spending the same one (see `renewSession` in `authentication.ts`).
 * Null when the provider refused it, which ends the session. Any other failure is thrown.
 */
export async function refreshSession(
  config: ProviderConfig,
  refreshToken: string,
  { id, login, signedInAt }: Pick<Session, "id" | "login" | "signedInAt">,
  signal?: AbortSignal,
): Promise<Session | null> {
  try {
    const token = await postToken(
      config,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      signal,
    );

    return toSession(token, { id, login }, signedInAt);
  } catch (err) {
    if (err instanceof OAuthError) return null;

    throw err;
  }
}

export const logUnrevoked = (error: unknown): void =>
  console.error("[astronaut-cms] A token could not be revoked:", error);

/** Revokes tokens the provider just issued, best effort. A session that may have lapsed ends through `endSession`. */
export async function revokeToken(
  config: ProviderConfig,
  { token, refreshToken = token }: Pick<Session, "token" | "refreshToken">,
): Promise<void> {
  try {
    const signal = AbortSignal.timeout(5_000);
    const secret = clientSecret(config);
    const [url, init]: [string, RequestInit] =
      config.type === "github"
        ? [
            `https://api.github.com/applications/${encodeURIComponent(config.clientId)}/token`,
            {
              method: "DELETE",
              headers: {
                accept: "application/vnd.github+json",
                authorization: basicAuthorization(config.clientId, secret),
                "content-type": "application/json",
                "x-github-api-version": GITHUB_API_VERSION,
              },
              body: JSON.stringify({ access_token: token }),
            },
          ]
        : [
            joinUrl(config.instanceUrl, "oauth/revoke"),
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                client_id: config.clientId,
                client_secret: secret,
                token: refreshToken,
              }),
            },
          ];
    const response = await upstreamFetch(url, { ...init, redirect: "manual", signal });

    await response.body?.cancel();

    // GitHub no longer finds a token that lapsed.
    if (!response.ok && response.status !== 404) {
      throw new Error(`The provider answered ${response.status}.`);
    }
  } catch (error) {
    // Nothing the editor could act on.
    logUnrevoked(error);
  }
}

/** What a provider answers to a target it will not let this token at. A 401 or a 429 is no refusal of access. */
const REFUSED = new Set([403, 404]);

/** A lookup whose refusal means "not permitted", while anything else, an outage say, stays a failure. */
const optional = <T>(lookup: Promise<T>): Promise<T | null> =>
  lookup.catch((err: unknown) => {
    if (err instanceof ApiError && REFUSED.has(err.status)) return null;

    throw err;
  });

/** The editor's username, once it is established they may write to the target. Live sessions are re-checked against it. */
export async function verifyAccess(config: ProviderConfig, token: string): Promise<EditorIdentity> {
  const editor =
    config.type === "github"
      ? await verifyGitHub(token, `${config.owner}/${config.repo}`)
      : await verifyGitLab(token, config.project, config.instanceUrl);

  return editorIdentity.parse(editor);
}

async function verifyGitHub(token: string, repo: string): Promise<EditorIdentity> {
  const api = githubClient(token);
  const [user, repository] = await Promise.all([
    optional(api.json(editorIdentity, { path: "user" })),
    optional(
      api.json(z.object({ permissions: z.object({ push: z.boolean().optional() }).optional() }), {
        path: `repos/${repo}`,
      }),
    ),
  ]);

  if (!repository?.permissions?.push || !user) {
    throw new AccessDeniedError(`You need write access to ${repo} to use this CMS.`);
  }

  return user;
}

/** GitLab names a user by a global id such as `gid://gitlab/User/21`. */
const globalId = z
  .string()
  .transform((id) => Number(id.slice(id.lastIndexOf("/") + 1)))
  .pipe(z.int().positive());

/** The access level counts membership through ancestor groups and groups the project is shared with too. */
const GITLAB_ACCESS_QUERY = `query ($project: ID!) {
  currentUser { id username }
  project(fullPath: $project) { maxAccessLevel { integerValue } }
}`;

const gitlabAccess = z.object({
  currentUser: z.object({ id: globalId, username: z.string() }).nullable(),
  project: z.object({ maxAccessLevel: z.object({ integerValue: z.int().nullable() }) }).nullable(),
});

async function verifyGitLab(
  token: string,
  project: string,
  instanceUrl: string,
): Promise<EditorIdentity> {
  const api = gitlabClient(instanceUrl, token);
  const access = await optional(api.graphql(gitlabAccess, GITLAB_ACCESS_QUERY, { project }));
  const user = access?.currentUser;
  const level = access?.project?.maxAccessLevel.integerValue ?? 0;

  if (user && !access.project) throw new AccessDeniedError(unknownProject(project));

  if (!user || level < MIN_GITLAB_ACCESS_LEVEL) {
    throw new AccessDeniedError(`You need write access to ${project} to use this CMS.`);
  }

  return { id: user.id, login: user.username };
}
