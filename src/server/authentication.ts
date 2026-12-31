/** Who a request acts for, and how an editor signs in. */
import { client as clientConfig, server as serverConfig } from "virtual:astronaut-cms/server";
import { API_BASE, API_CALLBACK } from "@/shared/auth";
import { Coalesced } from "@/shared/coalesce";
import { networkOf, RateLimiter } from "@/shared/rate-limit";
import { cmsPath, isLoopback, joinUrl } from "@/shared/url";
import type { ProxyIdentity } from "@/server/access-proxy";
import { ApiError, HttpError } from "@/server/errors";
import { logSecurity } from "@/server/failures";
import {
  AccessDeniedError,
  authorizationUrl,
  challengeFor,
  clientSecret,
  createVerifier,
  logUnrevoked,
  refreshSession,
  revokeToken,
  verifyAccess,
  type ProviderConfig,
} from "@/server/oauth";
import { html, htmlPage } from "@/server/page";
import { SealingKey } from "@/server/seal";
import {
  createCookies,
  editorActor,
  needsRefresh,
  type Session,
  type SessionKey,
} from "@/server/session";
import type { DevBranch } from "@/server/storage/dev-branch";

/** Sign-in, the only work an unauthenticated caller can cause, per client network. */
const signIn = new RateLimiter(20);

/** Path of the CMS API, which is also where its cookies apply, so they never reach the site's or the admin's pages. */
export const apiPath = joinUrl(serverConfig.root, API_BASE);

export const cookies = createCookies(apiPath, serverConfig.session);

export const homePath = cmsPath(serverConfig, "/");

/** The full address of a path of the CMS, on the host a request came in at. */
export const cmsUrl = (url: URL, path: string): string =>
  new URL(cmsPath(serverConfig, path), url).href;

export const callbackUrl = (url: URL): string => cmsUrl(url, API_CALLBACK);

/** The configured provider, or null when this deployment stores content locally. */
export const provider = serverConfig.storage.type === "local" ? null : serverConfig.storage;

/** What a key is derived from: the client secret, this deployment, and whom or what the key is `bound` to. */
export const keyMaterial = (provider: ProviderConfig, bound: string | null): string =>
  JSON.stringify([
    clientSecret(provider),
    provider.type,
    provider.clientId,
    ...(provider.type === "github"
      ? [null, `${provider.owner}/${provider.repo}`]
      : [provider.instanceUrl, provider.project]),
    bound,
  ]);

/** Binds all cookies to this deployment and proxy identity. */
export const sessionKey = (provider: ProviderConfig, { subject }: ProxyIdentity): SessionKey =>
  new SealingKey(keyMaterial(provider, subject));

/** `astro dev` has no provider: the editor is whoever reaches it on a loopback name, since a DNS name can be rebound. */
const localSession = (local?: DevBranch): Session => ({
  id: 0,
  token: "",
  signedInAt: 0,
  login: local?.login ?? "local",
  local,
});

/** A session after its access check. */
type CheckedSession =
  | { kind: "session"; session: Session }
  /** A real session whose editor no longer has repository access. */
  | { kind: "revoked"; session: Session }
  /** A real session the provider could not be asked about for too long. */
  | { kind: "unconfirmed"; session: Session; failure: unknown };

/** The session of an editor who may still edit the site, anything else being thrown. */
export function sessionOf(checked: CheckedSession): Session {
  if (checked.kind === "unconfirmed") throw checked.failure;

  if (checked.kind === "revoked") {
    throw new HttpError("You no longer have permission to edit this site.", "forbidden");
  }

  return checked.session;
}

/** Asks the provider about a session whose last check lapsed. */
async function checkSession(
  provider: ProviderConfig,
  session: Session,
): Promise<CheckedSession | { kind: "anonymous" }> {
  const { accessCheckMs } = serverConfig.session;
  const checkedAt = session.checkedAt ?? 0;

  if (checkedAt + accessCheckMs > Date.now()) return { kind: "session", session };

  try {
    const { actor, at } = await checks.run(session.token, () =>
      checkAccess(provider, session.token),
    );

    if (actor === null) return { kind: "revoked", session };

    return actor === editorActor(session)
      ? { kind: "session", session: { ...session, checkedAt: at } }
      : { kind: "anonymous" };
  } catch (failure) {
    // An unknown token is a lapsed session. An outage keeps the last good check for one more window.
    if (failure instanceof ApiError && failure.status === 401) return { kind: "anonymous" };

    return checkedAt + 2 * accessCheckMs <= Date.now()
      ? { kind: "unconfirmed", session, failure }
      : { kind: "session", session };
  }
}

/** What the provider answered about a token, and when. */
interface AccessCheck {
  /** The editor, null for one who may no longer edit the site. */
  actor: string | null;
  /** Epoch milliseconds, which becomes the session's `checkedAt`. */
  at: number;
}

/** How long a provider outage answers for a token, short since only definite answers deserve the full window. */
const FAILURE_TTL_MS = 15_000;

/**
 * Token to its latest answer, so a client replaying a cookie with a lapsed `checkedAt` cannot cost a
 * provider round trip per request. An outage is kept only briefly, so a recovered provider is asked again soon.
 */
const checks = new Coalesced<AccessCheck>(serverConfig.session.accessCheckMs, FAILURE_TTL_MS);

/** How long a completed refresh answers for the token it consumed, outlasting a request that read the cookie just before. */
const REFRESH_TTL_MS = 60_000;

/** Refresh token to the session that replaced it, or null where the provider refused it. */
const refreshes = new Coalesced<Session | null>(REFRESH_TTL_MS);

/** The session after its refresh token was spent, null where the provider refused it. Shared, since both providers rotate the token and one navigation fires several requests. */
export const renewSession = (
  provider: ProviderConfig,
  refreshToken: string,
  editor: Pick<Session, "id" | "login" | "signedInAt">,
  signal?: AbortSignal,
): Promise<Session | null> =>
  refreshes.run(refreshToken, () => refreshSession(provider, refreshToken, editor, signal));

/**
 * Ends a session at the provider, which takes only the latest tokens for it. So it is renewed first, or a renewal
 * of the last minute found, and no copy of its cookie gets that one here. Another instance's renewal stays unknown.
 */
export async function endSession(provider: ProviderConfig, session: Session): Promise<void> {
  const { refreshToken } = session;
  let latest: Session | null = null;

  if (refreshToken) {
    try {
      latest = await renewSession(provider, refreshToken, session, AbortSignal.timeout(5_000));
    } catch (error) {
      logUnrevoked(error);
    }

    refreshes.settle(refreshToken, null);
  }

  await revokeToken(provider, latest ?? session);
}

/** Whose token this is. Only a definite refusal is an answer, anything else is thrown. */
async function checkAccess(provider: ProviderConfig, token: string): Promise<AccessCheck> {
  try {
    return { at: Date.now(), actor: editorActor(await verifyAccess(provider, token)) };
  } catch (err) {
    if (!(err instanceof AccessDeniedError)) throw err;

    logSecurity("forbidden", undefined, err);

    return { at: Date.now(), actor: null };
  }
}

/** A request without a usable session, told apart for the same reason as in {@link Authenticated}. */
type Unauthenticated = { kind: "anonymous" } | { kind: "misconfigured" } | { kind: "remote" };

/**
 * What a request turned out to be. `misconfigured` stays apart from `anonymous` so the sign-in page can say why nobody can sign in.
 * `cookie` is set when the session changed, which the browser has to be given however the check went, its refresh token being used up.
 */
export type Authenticated = (CheckedSession & { cookie?: string }) | Unauthenticated;

/** The session the cookie carries as sealed, before the provider is asked about it, which is all signing out needs. */
export async function unseal(
  raw: string | undefined,
  provider: ProviderConfig,
  identity: ProxyIdentity,
): Promise<{ kind: "sealed"; session: Session; key: SessionKey } | Unauthenticated> {
  // No cookie, no work, and no way to learn from the answer whether the deployment is configured.
  if (!raw) return { kind: "anonymous" };

  let key: SessionKey;

  try {
    key = sessionKey(provider, identity);
  } catch {
    return { kind: "misconfigured" };
  }

  const session = await cookies.session.verify(key, raw);

  return session ? { kind: "sealed", session, key } : { kind: "anonymous" };
}

/** Who a request is from and whether they may still act: the session renewed and re-checked where due, its cookie re-issued once. */
export async function authenticate(
  request: Request,
  url: URL,
  identity: ProxyIdentity,
  local?: DevBranch,
): Promise<Authenticated> {
  // Local files are only ever edited on a loopback name.
  if (!provider && !isLoopback(url)) return { kind: "remote" };

  if (cookies.signedOut.read(request)) return { kind: "anonymous" };

  if (!provider) return { kind: "session", session: localSession(local) };

  const sealed = await unseal(cookies.session.read(request), provider, identity);

  if (sealed.kind !== "sealed") return sealed;

  const { session: stored, key } = sealed;
  let session = stored;

  if (needsRefresh(session)) {
    const { refreshToken } = session;

    if (!refreshToken) return { kind: "anonymous" };

    const renewed = await renewSession(provider, refreshToken, session);

    if (!renewed) return { kind: "anonymous" };

    // The access confirmation carries over, a new token not changing it.
    session = { ...renewed, ...(session.checkedAt != null && { checkedAt: session.checkedAt }) };
  }

  const checked = await checkSession(provider, session);

  if (checked.kind === "anonymous" || checked.session === stored) return checked;

  return { ...checked, cookie: await cookies.session.issue(url, key, checked.session) };
}

/** Counts a sign-in step of the caller's network and returns zero, or the seconds to wait if refused. */
export function signInWait(clientAddress?: string): number {
  const network = networkOf(clientAddress);

  if (!network) logSecurity("invalidClientAddress");

  return signIn.count(network ?? "anonymous");
}

/** Stop the navigation here so a refusal costs no further page load or session probe. */
export function signInLimited(url: URL, retryAfter: number): Response {
  logSecurity("rateLimited", "signIn");

  const home = new URL(homePath, url).pathname;
  const seconds = String(retryAfter);
  const notice =
    clientConfig.locale === "de"
      ? html`<p>
          Zu viele Anmeldeversuche. Bitte ${seconds} s warten.
          <a href="${home}">Zurück zur Anmeldung</a>
        </p>`
      : html`<p>
          Too many sign-in attempts. Wait ${seconds} s. <a href="${home}">Return to sign-in</a>
        </p>`;

  return htmlPage(notice, 429, { "retry-after": seconds });
}

/** Relative destinations and writable headers rule out Response.redirect. */
export function signInRedirect(location: string, ...values: (string | undefined)[]): Response {
  const headers = new Headers({ location });

  for (const value of values) {
    if (value) headers.append("set-cookie", value);
  }

  return new Response(null, { status: 302, headers });
}

/** Sends the editor to the provider, with what to do once they are back sealed into the sign-in cookie. */
export async function toProvider(
  provider: ProviderConfig,
  url: URL,
  identity: ProxyIdentity,
  then: { returnTo?: string },
  chooseAccount = false,
): Promise<Response> {
  const verifier = createVerifier();
  const location = authorizationUrl(
    provider,
    callbackUrl(url),
    challengeFor(verifier),
    chooseAccount,
  );
  const cookie = await cookies.login.issue(url, sessionKey(provider, identity), {
    verifier,
    ...then,
  });

  return signInRedirect(location, cookie);
}
