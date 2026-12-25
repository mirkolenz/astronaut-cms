/**
 * The server exchanges the authorization code and keeps the token in a sealed cookie.
 * Both providers run the authorization-code flow with PKCE, which binds a code to the browser that asked
 * for it and is the callback's whole CSRF defence. `state` carries the challenge so a callback is refused
 * before any code is spent.
 */
import { hash, randomBytes } from "node:crypto";
import { z } from "astro/zod";
import { GITHUB_CLIENT_SECRET_ENV, GITLAB_CLIENT_SECRET_ENV } from "@/shared/auth";
import { GITLAB_CLOUD, parseRepo } from "@/shared/repo";
import { basicAuthorization } from "@/shared/http";
import { joinUrl } from "@/shared/url";
import { getSecret } from "astro:env/server";
import { ApiError, apiError } from "@/server/errors";
import { editorIdentity, type EditorIdentity, type Session } from "@/server/session";
import { upstreamFetch } from "@/server/upstream";
import { githubClient } from "@/server/storage/github";
import { gitlabClient } from "@/server/storage/gitlab";
import type { StorageType } from "@/integration/config-schema";

/** GitLab access levels: 30 = Developer, the lowest that may push and open MRs. */
const MIN_GITLAB_ACCESS_LEVEL = 30;

/** The providers that sign anyone in. `astro dev` against the working tree has none. */
type OAuthProvider = Exclude<StorageType, "local">;

/** What a provider needs from the CMS config to run a login. */
export interface ProviderConfig {
  provider: OAuthProvider;
  clientId: string;
  /** `owner/repo` for GitHub, the project path for GitLab. */
  target: string;
  /** GitLab only. */
  instanceUrl?: string;
  scopes: string[];
}

interface Endpoints {
  authorize: string;
  token: string;
}

const SECRET_ENV: Record<OAuthProvider, string> = {
  github: GITHUB_CLIENT_SECRET_ENV,
  gitlab: GITLAB_CLIENT_SECRET_ENV,
};

/** The GitLab instance this deployment talks to. */
const gitlabUrl = (config: ProviderConfig): string => config.instanceUrl ?? GITLAB_CLOUD;

function endpoints(config: ProviderConfig): Endpoints {
  if (config.provider === "github") {
    return {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
    };
  }

  return {
    authorize: joinUrl(gitlabUrl(config), "oauth/authorize"),
    token: joinUrl(gitlabUrl(config), "oauth/token"),
  };
}

export class OAuthError extends Error {}

/** A sign-in by someone the provider knows but who may not write to the target. */
export class AccessDeniedError extends OAuthError {}

/** The OAuth client secret, which the session cookie's key is derived from. Missing, it names itself. */
export function clientSecret(config: ProviderConfig): string {
  const secretEnv = SECRET_ENV[config.provider];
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

  if (config.provider === "github") {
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
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  error: z.never().optional(),
});

const tokenErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
});

type TokenResponse = z.infer<typeof tokenSchema>;

async function postToken(
  config: ProviderConfig,
  params: Record<string, string>,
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
  });

  // A redirect, outage or rate limit says nothing about the grant.
  const { status } = response;

  if ((status >= 300 && status < 400) || status === 429 || status >= 500) {
    throw await apiError(response, "Sign-in");
  }

  const answer: unknown = await response.json().catch(() => ({}));
  const token = tokenSchema.safeParse(answer);

  if (response.ok && token.success) return token.data;

  const { error, error_description } = tokenErrorSchema.safeParse(answer).data ?? {};

  throw new OAuthError(error_description ?? error ?? "Sign-in failed.");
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
      config.provider === "github" && requireGitHubApp(token.access_token),
    ]);
    const now = Date.now();

    return { ...toSession(token, editor, now), checkedAt: now };
  } catch (error) {
    await revokeToken(config, token.access_token);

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
 * so the caller has to keep two requests from spending the same one (see `refreshes` in `handler.ts`).
 * Null when the provider refused it, which ends the session. Any other failure is thrown.
 */
export async function refreshSession(
  config: ProviderConfig,
  refreshToken: string,
  { id, login, signedInAt }: Pick<Session, "id" | "login" | "signedInAt">,
): Promise<Session | null> {
  try {
    const token = await postToken(config, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });

    return toSession(token, { id, login }, signedInAt);
  } catch (err) {
    if (err instanceof OAuthError) return null;

    throw err;
  }
}

/** Ends the provider's side of a token, best effort since a sign-out clears the cookie whatever happens here. */
export async function revokeToken(config: ProviderConfig, token: string): Promise<void> {
  try {
    const secret = clientSecret(config);
    const [url, init]: [string, RequestInit] =
      config.provider === "github"
        ? [
            `https://api.github.com/applications/${encodeURIComponent(config.clientId)}/token`,
            {
              method: "DELETE",
              headers: {
                accept: "application/vnd.github+json",
                authorization: basicAuthorization(config.clientId, secret),
                "content-type": "application/json",
              },
              body: JSON.stringify({ access_token: token }),
            },
          ]
        : [
            joinUrl(gitlabUrl(config), "oauth/revoke"),
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                client_id: config.clientId,
                client_secret: secret,
                token,
              }),
            },
          ];
    const response = await upstreamFetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
    });

    await response.body?.cancel();
  } catch {
    // Nothing the editor could act on.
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
    config.provider === "github"
      ? await verifyGitHub(token, config.target)
      : await verifyGitLab(token, config.target, gitlabUrl(config));

  return editorIdentity.parse(editor);
}

async function verifyGitHub(token: string, repo: string): Promise<EditorIdentity> {
  const { owner, repo: name } = parseRepo(repo);
  const api = githubClient(token);
  const [user, repository] = await Promise.all([
    optional(api.json(editorIdentity, { path: "user" })),
    optional(
      api.json(z.object({ permissions: z.object({ push: z.boolean().optional() }).optional() }), {
        path: `repos/${owner}/${name}`,
      }),
    ),
  ]);

  if (!repository?.permissions?.push || !user) {
    throw new AccessDeniedError(`You need write access to ${repo} to use this CMS.`);
  }

  return user;
}

async function verifyGitLab(
  token: string,
  project: string,
  instanceUrl: string,
): Promise<EditorIdentity> {
  const api = gitlabClient(instanceUrl, token);
  const [user, repository] = await Promise.all([
    optional(api.json(z.object({ id: z.int(), username: z.string() }), { path: "user" })),
    optional(
      api.json(z.object({ id: z.int() }), {
        path: `projects/${encodeURIComponent(project)}`,
      }),
    ),
  ]);

  // Membership through ancestor groups and groups the project is shared with counts too.
  const member =
    user &&
    repository &&
    (await optional(
      api.json(z.object({ access_level: z.int() }), {
        path: `projects/${repository.id}/members/all/${user.id}`,
      }),
    ));

  if (!user || (member?.access_level ?? 0) < MIN_GITLAB_ACCESS_LEVEL) {
    throw new AccessDeniedError(`You need write access to ${project} to use this CMS.`);
  }

  return { id: user.id, login: user.username };
}
