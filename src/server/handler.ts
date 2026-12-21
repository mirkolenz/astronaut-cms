/**
 * The whole CMS server, as one handler over Web `Request` and `Response` that runs on every adapter.
 * Content, media and the changeset all go through the single `rpc` path into {@link dispatch}.
 */
import { z } from "astro/zod";
import {
  client as clientConfig,
  handlers,
  server as serverConfig,
} from "virtual:astronaut-cms/server";
import {
  API_BASE,
  API_CALLBACK,
  API_LOGIN,
  ANSWER_HEADER,
  ANSWERED,
  ERROR_PARAM,
  MAX_BATCH_OPS,
  RETURN_PARAM,
  SIGNED_IN_PARAM,
  SIGNED_OUT,
  type SessionState,
  type SignInError,
} from "@/shared/auth";
import { isWriteOperation } from "@/shared/operations";
import { ContentValidationError } from "@/shared/diagnostics";
import {
  BodyTooLargeError,
  HARDENING_HEADERS,
  IncompleteBodyError,
  matchesEtag,
  parseByteRange,
  readCookie,
  readStream,
} from "@/shared/http";
import { fetchRange } from "@/server/ranges";
import { OID } from "@/server/lfs";
import { mediaOriginError, parseMediaLibrary, servedContentType } from "@/shared/media";
import { conformPath, isWithinPath, joinUrl, withoutTrailingSlash } from "@/shared/url";
import { RateLimiter, limited } from "@/shared/rate-limit";
import { Coalesced } from "@/shared/coalesce";
import { createRelay } from "@/ai/handler";
import { createContext, type RequestContext } from "@/server/context";
import { proxySubject } from "@/server/access-proxy";
import { ApiError, ERROR_STATUS, HttpError, readJson } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import { MergeConflictError, StaleWriteError, isNotFound } from "@/server/storage/types";
import { assertSiteMediaEditable, dispatch, type OperationResult } from "@/server/operations";
import {
  AccessDeniedError,
  authorizationUrl,
  challengeFor,
  clientSecret,
  createVerifier,
  exchangeCode,
  OAuthError,
  refreshSession,
  revokeSession,
  verifyAccess,
  type ProviderConfig,
} from "@/server/oauth";
import {
  SESSION_COOKIE,
  cmsCookie,
  editorActor,
  isLoopback,
  isSameOrigin,
  issue,
  loginSchema,
  needsRefresh,
  sessionSchema,
  verify,
  type Login,
  type Session,
} from "@/server/session";
import { errorMessage, type ErrorCode, type Failure } from "@/shared/errors";

/** An RPC body is entry data, which is text. A media upload takes its own route. */
const MAX_RPC_BYTES = 4 * 1024 * 1024;

/** Carries the PKCE verifier between the redirect out and the redirect back. */
const LOGIN_COOKIE = "astronaut_cms_login";
const LOGIN_MAX_AGE_MS = 10 * 60_000;

/**
 * Set by signing out and cleared by the next sign-in, so the admin shows the
 * sign-in button instead of signing the editor straight back in.
 */
const SIGNED_OUT_COOKIE = "astronaut_cms_signed_out";

/**
 * Sign-in, the only work an unauthenticated caller can cause, per client
 * address. Generous against real use: one sign-in per editor per session.
 */
const signIn = new RateLimiter({ requests: 20, windowMs: 60_000, concurrency: 4 });

/**
 * Code exchanges, which call the provider, charged to everybody at once so a
 * flood cannot get the deployment's address rate-limited there. Behind
 * {@link signIn}, so no single caller can spend it.
 */
const exchanges = new RateLimiter({ requests: 120, windowMs: 60_000, concurrency: 16 });

/**
 * Operations per editor, well above what a person produces, to bound a runaway
 * agent loop or a compromised tab.
 */
const rpc = new RateLimiter({ requests: 300, windowMs: 60_000, concurrency: 12 });

/**
 * Uploads per editor, apart from {@link rpc}, so a long upload never holds a slot
 * operations need, and queued like {@link mediaReads}, since a drop of many files sends them in a burst.
 */
const uploads = new RateLimiter({ requests: 300, windowMs: 60_000, concurrency: 4, queue: 100 });

/**
 * Media reads per editor, higher since a media page asks for a thumbnail per
 * file, and queued rather than refused, since a grid asks for them all at once.
 */
const mediaReads = new RateLimiter({
  requests: 1200,
  windowMs: 60_000,
  concurrency: 24,
  queue: 200,
});

/** The assistant's relay, which exists only where the assistant does. */
const assistant = serverConfig.ai && createRelay(serverConfig.ai);

const tooManyRequests = () =>
  new HttpError("Too many requests. Wait a moment and try again.", "rateLimited");

/** Ends a sign-in, which the admin is told of only as one of a closed set of reasons. */
class SignInFailure extends Error {
  readonly reason: SignInError;

  constructor(reason: SignInError) {
    super(reason);
    this.reason = reason;
  }
}

const tooManySignIns = () => new SignInFailure("busy");

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

const fail = (message: string, code: ErrorCode): Response =>
  toResponse(new HttpError(message, code));

/**
 * Path of the CMS API, which is also where the CMS's cookies apply: its own API
 * routes and nothing else, so they are never attached to a request for the
 * site's own pages or the admin's. The admin page is a static shell that reads
 * no session (see `astro/admin.astro`), which is what lets the scope stay this
 * narrow.
 */
const apiPath = joinUrl(serverConfig.root, API_BASE);

/** One of the CMS's cookies, scoped to its API, or the expired form of it without a value. */
const apiCookie =
  (name: string, maxAgeMs: number, sameSite: "Strict" | "Lax" = "Strict") =>
  (url: URL, value?: string): string =>
    cmsCookie({ name, url, path: apiPath, value, maxAgeMs, sameSite });

/** The session cookie, or the expired form of it that signing out sets. */
const sessionCookie = apiCookie(SESSION_COOKIE, serverConfig.session.maxAgeMs);

/** The signed-out marker, or the expired form of it that signing in sets. */
const signedOutCookie = apiCookie(SIGNED_OUT_COOKIE, serverConfig.session.maxAgeMs);

/**
 * The sign-in cookie, or the expired form of it every callback sets. A verifier
 * is spent on the one code it was minted for, so it is torn up whichever way the
 * callback ends rather than left to time out.
 */
const loginCookie = apiCookie(LOGIN_COOKIE, LOGIN_MAX_AGE_MS, "Lax");

/** The token inside it, whose own `exp` matches the cookie's `Max-Age`. */
const issueSession = (session: Session, secret: string): Promise<string> =>
  issue(
    "session",
    session,
    secret,
    session.signedInAt + serverConfig.session.maxAgeMs - Date.now(),
  );

/** The CMS's own path for a path under its root, which is what every redirect of the admin names. */
const cmsPath = (path: string): string =>
  conformPath(joinUrl(serverConfig.root, path), serverConfig.trailingSlash);

const site = serverConfig.siteOrigin ? new URL(serverConfig.siteOrigin) : null;

/**
 * The request's URL with the scheme `site` gives its host, since a TLS-terminating
 * proxy may have handed the request on as plain http. Any other host keeps its own.
 */
function adminUrl(url: URL): URL {
  if (!site || !provider || site.host !== url.host) return url;

  const resolved = new URL(site.origin);
  resolved.pathname = url.pathname;
  resolved.search = url.search;

  return resolved;
}

const callbackUrl = (url: URL): string => new URL(cmsPath(API_CALLBACK), url.origin).href;

/**
 * What the session cookie's key is derived from: the OAuth client secret, so rotating it ends every session,
 * bound to this deployment and access proxy identity. JSON, so no combination can collide with another.
 */
function sessionSecret(provider: ProviderConfig, subject: string | null): string {
  return JSON.stringify([
    clientSecret(provider),
    provider.provider,
    provider.clientId,
    provider.instanceUrl,
    provider.target,
    subject,
  ]);
}

/** The configured provider, or null when this deployment stores content locally. */
function providerConfig(): ProviderConfig | null {
  const { storage } = serverConfig;

  if (storage.type === "github") {
    return {
      provider: "github",
      clientId: storage.clientId,
      target: `${storage.owner}/${storage.repo}`,
      scopes: [],
    };
  }

  if (storage.type === "gitlab") {
    return {
      provider: "gitlab",
      clientId: storage.clientId,
      target: storage.project,
      instanceUrl: storage.instanceUrl,
      scopes: storage.scopes,
    };
  }

  return null;
}

/** The configured provider, fixed for the life of the instance. */
const provider = providerConfig();

/**
 * `astro dev` against the working tree has no provider and therefore no sign-in:
 * the editor is whoever can reach the dev server on a loopback name. Any other
 * host is refused, since a DNS name can be rebound to this machine by a page
 * the developer happens to have open.
 */
const LOCAL_SESSION: Session = { id: 0, token: "", login: "local", signedInAt: 0 };

/** A request without a usable session, told apart for the same reason as in {@link Authenticated}. */
type Unauthenticated = { kind: "anonymous" } | { kind: "misconfigured"; error: string };

/**
 * What a request turned out to be. `misconfigured` is kept distinct from
 * `anonymous` because the two are answered in different places: the API treats
 * both as "not signed in", while the sign-in page is the one screen where an
 * operator will see why nobody can sign in at all.
 */
type Authenticated =
  | {
      kind: "session";
      session: Session;
      /** Set when the token was renewed and the browser has to be given the new cookie. */
      cookie?: string;
    }
  /** A real session whose editor no longer has repository access. */
  | { kind: "revoked"; error: string }
  | Unauthenticated;

/**
 * The session the cookie carries as it was sealed, with the secret it was sealed
 * under, before anything asks the provider about it. All that signing out needs.
 */
async function unseal(
  request: Request,
  provider: ProviderConfig,
  subject: string | null,
): Promise<{ kind: "sealed"; session: Session; secret: string } | Unauthenticated> {
  const raw = readCookie(request.headers.get("cookie"), SESSION_COOKIE);

  // No cookie, no work: an anonymous request costs a header lookup and nothing
  // else, no environment read, no key derivation, and no way to learn from the
  // answer whether the deployment is configured.
  if (!raw) return { kind: "anonymous" };

  let secret: string;
  try {
    secret = sessionSecret(provider, subject);
  } catch (err) {
    // A deployment that cannot reach its secret cannot have issued this cookie
    // either, so whoever sent one is told nothing more than "not signed in".
    return { kind: "misconfigured", error: describeFailure(err) };
  }

  // A cookie another deployment or proxy identity sealed does not decrypt here,
  // see `sessionSecret`.
  const session = await verify("session", raw, secret, sessionSchema);

  return session ? { kind: "sealed", session, secret } : { kind: "anonymous" };
}

/**
 * Who a request is from, and whether they may still act: the session read, renewed
 * where its token lapsed, and re-checked where that is due, its cookie re-issued once for whatever changed.
 */
async function authenticate(
  request: Request,
  url: URL,
  subject: string | null,
): Promise<Authenticated> {
  if (!provider) {
    return isLoopback(url)
      ? { kind: "session", session: LOCAL_SESSION }
      : { kind: "misconfigured", error: "The local CMS only answers on localhost." };
  }

  if (readCookie(request.headers.get("cookie"), SIGNED_OUT_COOKIE)) return { kind: "anonymous" };

  const sealed = await unseal(request, provider, subject);

  if (sealed.kind !== "sealed") return sealed;

  const { session: stored, secret } = sealed;
  let session = stored;

  if (needsRefresh(session)) {
    const { refreshToken } = session;

    if (!refreshToken) return { kind: "anonymous" };

    // Shared, because both providers rotate the refresh token: the several
    // requests one navigation fires would otherwise each spend the same one, the
    // first would win, and the rest would be handed a token already invalidated.
    const renewed = await refreshes.run(refreshToken, () =>
      refreshSession(provider, refreshToken, session),
    );

    if (!renewed) return { kind: "anonymous" };

    // The confirmation carries over: it says this editor still has repository
    // access, which a new token for the same editor does not change.
    session = { ...renewed, ...(session.checkedAt != null && { checkedAt: session.checkedAt }) };
  }

  const { accessCheckMs } = serverConfig.session;
  const checkedAt = session.checkedAt ?? 0;

  if (checkedAt + accessCheckMs <= Date.now()) {
    const check = await checkAccess(provider, session.token);

    if (check.error) return { kind: "revoked", error: check.error };

    if ("failure" in check) {
      // A token the provider no longer knows is a lapsed session. An outage keeps
      // the last good check for one more window, and only past that is the answer.
      if (check.failure instanceof ApiError && check.failure.status === 401) {
        return { kind: "anonymous" };
      }

      if (checkedAt + 2 * accessCheckMs <= Date.now()) throw check.failure;
    } else if (check.actor === editorActor(session)) {
      session = { ...session, checkedAt: check.at };
    } else {
      return { kind: "anonymous" };
    }
  }

  // Only when something actually changed, which is a renewed token, a fresh
  // confirmation, or both.
  const cookie =
    session === stored ? undefined : sessionCookie(url, await issueSession(session, secret));

  return { kind: "session", session, cookie };
}

const describeFailure = (err: unknown): string =>
  err instanceof OAuthError ? err.message : "Sign-in is unavailable.";

/** What the provider answered about a token, and when. */
interface AccessCheck {
  /** Why the token may no longer be used, absent while it still may. */
  error?: string;
  /** Why the provider could not say, an outage say, kept like an answer so no request waits on it again. */
  failure?: unknown;
  actor?: string;
  /** Epoch milliseconds, which becomes the session's `checkedAt`. */
  at: number;
}

/**
 * Token to its latest check, kept for the window so a client replaying a cookie
 * with a lapsed `checkedAt` cannot make every request a provider round trip.
 * The session takes the check's own time, so the window is not doubled.
 */
const checks = new Coalesced<AccessCheck>(serverConfig.session.accessCheckMs);

/**
 * How long a completed refresh answers for the token it consumed. Long enough to
 * outlast a request that read the cookie just before another request spent it,
 * short enough that no session is served from here for its own sake.
 */
const REFRESH_TTL_MS = 60_000;

/** Refresh token to the session that replaced it, or null where the provider refused it. */
const refreshes = new Coalesced<Session | null>(REFRESH_TTL_MS);

/**
 * Whether this token may still be used, which guards what spends the deployment's
 * own credentials, the assistant and an object store. Only a definite refusal is an
 * `error`, anything else a `failure`, never mistaken for lost access.
 */
function checkAccess(provider: ProviderConfig, token: string): Promise<AccessCheck> {
  return checks.run(token, async () => {
    try {
      return { at: Date.now(), actor: editorActor(await verifyAccess(provider, token)) };
    } catch (err) {
      if (err instanceof AccessDeniedError) return { error: err.message, at: Date.now() };

      return { failure: err, at: Date.now() };
    }
  });
}

/** Whether there is a session and, if so, what this deployment is. The only route that answers without one. */
function sessionState(request: Request, authenticated: Authenticated): SessionState {
  const cookies = request.headers.get("cookie");

  return {
    loginUrl: cmsPath(API_LOGIN),
    // A provider sends an editor who already granted the app straight back, so
    // the redirect costs no click. Suppressed once a sign-in is in flight, so a
    // browser that drops the session cookie lands on the page rather than in a
    // redirect loop, and after a sign-out. The shell suppresses it too after an error.
    autoLogin:
      readCookie(cookies, LOGIN_COOKIE) == null && readCookie(cookies, SIGNED_OUT_COOKIE) == null,
    // A deployment that cannot reach its own secret, or an editor who has lost
    // access, is the one thing worth reporting: both leave someone staring at a
    // sign-in button that will not work.
    ...("error" in authenticated && { error: authenticated.error }),
    ...(authenticated.kind === "session" && {
      config: clientConfig,
      editor: { actor: editorActor(authenticated.session), login: authenticated.session.login },
    }),
  };
}

const hardening = Object.entries(HARDENING_HEADERS);

/**
 * The whole API for one request. `clientAddress` is the caller's address as the
 * adapter determined it, which trusts a forwarded header only where the
 * platform sets one.
 */
export async function handle(request: Request, clientAddress?: string): Promise<Response> {
  const response = await answer(request, clientAddress).catch(toResponse);

  // On every answer, whichever route built it, so no route can leave them out.
  for (const [name, value] of hardening) response.headers.set(name, value);

  // An answer concerns the signed-in editor, so no cache may keep it unless its
  // route says otherwise, and a host may rely on every answer saying so.
  if (!response.headers.has("cache-control")) {
    response.headers.set("cache-control", "private, no-store");
  }

  if (!response.headers.has(ANSWER_HEADER)) response.headers.set(ANSWER_HEADER, ANSWERED);

  return response;
}

async function answer(request: Request, clientAddress?: string): Promise<Response> {
  const url = adminUrl(new URL(request.url));
  // The build can only compare the library with `site`, the admin may run on another host.
  const originError =
    clientConfig.media.s3 && mediaOriginError(clientConfig.media.s3.publicUrl, url.origin);

  if (originError) return fail(originError, "internal");

  // The injected route only matches below the API path, so it is a prefix.
  const path = withoutTrailingSlash(url.pathname.slice(apiPath.length));

  // Before anything else, the sign-in included, so a request that went around
  // the proxy reaches nothing at all.
  const subject = await proxySubject(request);

  // Both halves of the sign-in dance share a budget: the redirect out mints a
  // state cookie, and only a caller holding one can reach the exchange. Both are
  // navigations, so a failure lands on the admin rather than on a JSON error.
  const signingIn = (step: () => Promise<Response>): Promise<Response> =>
    limited(signIn, clientAddress ?? "anonymous", tooManySignIns, step).catch((err: unknown) =>
      endSignIn(
        url,
        `${cmsPath("/")}?${new URLSearchParams({ [ERROR_PARAM]: signInFailure(err) })}`,
      ),
    );

  // The provider sending the editor back is the one request another site
  // causes that the CMS takes, since the sign-in cookie vouches for it instead.
  if (path === "/callback" && request.method === "GET") {
    return signingIn(() => completeLogin(request, url, subject));
  }

  // A cookie rides along with any request this origin receives, whoever caused
  // it, a top-level `GET` from another site included, so everything else has to
  // prove the admin itself asked.
  if (!isSameOrigin(request, url)) return fail("Cross-origin request blocked.", "forbidden");

  if (path === "/login" && request.method === "GET")
    return signingIn(() => startLogin(url, subject));

  // A POST, so a third-party page cannot sign an editor out with a top-level
  // navigation. Ahead of `authenticate`, so signing out needs nothing of the
  // provider and still works for a session the CMS has stopped honouring.
  if (path === "/logout" && request.method === "POST") return signOut(request, url, subject);

  const authenticated = await authenticate(request, url, subject);
  const response = await route(path, request, url, authenticated).catch(toResponse);

  // A long streaming answer is exactly when a token lapses mid-request, so the
  // renewal cannot be the one response, a failed one included, that drops it.
  if (authenticated.kind === "session" && authenticated.cookie) {
    response.headers.append("set-cookie", authenticated.cookie);
  }

  return response;
}

/** Why a sign-in failed, as the admin is told it. Anything unforeseen is logged, never shown. */
function signInFailure(err: unknown): SignInError {
  if (err instanceof SignInFailure) return err.reason;
  if (err instanceof AccessDeniedError) return "access";

  console.error("[astronaut-cms] Sign-in failed:", err);

  return "failed";
}

/**
 * Either half of the sign-in dance, ended with a redirect. However it ends, the
 * verifier is spent: every answer tears up the cookie carrying it, so one code
 * can be redeemed against it and no more.
 */
function endSignIn(url: URL, location: string, session?: string): Response {
  const headers = new Headers({ location });

  headers.append("set-cookie", loginCookie(url));

  if (session) {
    headers.append("set-cookie", session);
    headers.append("set-cookie", signedOutCookie(url));
  }

  return new Response(null, { status: 302, headers });
}

async function signOut(request: Request, url: URL, subject: string | null): Promise<Response> {
  const sealed = provider && (await unseal(request, provider, subject));

  // The token as well as the cookie, so the grant ends here rather than
  // whenever it would have lapsed. `local` has no provider and no token.
  if (sealed && sealed.kind === "sealed") await revokeSession(provider, sealed.session);

  // Media the browser keeps for good under its versioned URL goes with the session.
  const response = json({ ok: true }, 200, {
    "set-cookie": sessionCookie(url),
    "clear-site-data": '"cache"',
  });

  response.headers.append("set-cookie", signedOutCookie(url, "1"));

  return response;
}

async function route(
  path: string,
  request: Request,
  url: URL,
  authenticated: Authenticated,
): Promise<Response> {
  // Answered for anyone, signed in or not: it is the question the shell asks to
  // find out which it is.
  if (path === "/session" && request.method === "GET") {
    return json(sessionState(request, authenticated));
  }

  if (authenticated.kind === "revoked") return fail(authenticated.error, "forbidden");

  // A misconfigured deployment reads as unsigned here. It says why to the
  // shell's probe, not to whoever sent a cookie.
  if (authenticated.kind !== "session") return fail("Not signed in.", "signedOut");

  const { session } = authenticated;

  // Before the context, which the site's handlers have no use for, and which a
  // runtime without the working tree could not build for local storage.
  const page = PAGE_ROUTE.exec({ pathname: path })?.pathname.groups;

  if (page) {
    return limited(rpc, session.login, tooManyRequests, () =>
      servePage(page.key ?? "", page[0] ?? "", request, session),
    );
  }

  const ctx = createContext(session);

  if (path === "/rpc" && request.method === "POST") {
    const { data: calls } = batchSchema.safeParse(await readJson(request, MAX_RPC_BYTES));

    if (!calls) return fail("A batch of operations is required.", "invalid");

    if (calls.length > MAX_BATCH_OPS) {
      return fail(`A batch may carry at most ${MAX_BATCH_OPS} operations.`, "invalid");
    }

    return json(
      await limited(rpc, session.login, tooManyRequests, () => runBatch(ctx, calls), calls.length),
    );
  }

  const media = request.method === "GET" && MEDIA_ROUTE.exec({ pathname: path })?.pathname.groups;

  if (media) {
    return limited(mediaReads, session.login, tooManyRequests, () =>
      serveMedia(ctx, media.library ?? "", media[0] ?? "", request, url),
    );
  }

  if (assistant && path === "/ai/chat/completions" && request.method === "POST") {
    return assistant(request, session.login);
  }

  if (path === "/upload" && request.method === "PUT") {
    return limited(uploads, session.login, tooManyRequests, () => upload(ctx, request, url));
  }

  return fail("Not found.", "notFound");
}

/** A site's page: its key, then the path its handler is asked for. */
const PAGE_ROUTE = new URLPattern({ pathname: "/pages/:key{/*}?" });

/** A media file: its library, then its path within it. */
const MEDIA_ROUTE = new URLPattern({ pathname: "/media/:library/*" });

/** A decoded path segment that names more, or other, than one segment. */
const isUnsafeSegment = (segment: string): boolean =>
  segment === "." || segment === ".." || ["/", "\\", "\0"].some((char) => segment.includes(char));

/**
 * What a site's page handler may answer with. Caching, cookies and the CMS's own
 * signals stay the CMS's, whatever a handler or a service it fetched from sends.
 */
const PAGE_HEADERS = [
  "content-type",
  "content-language",
  "content-disposition",
  "etag",
  "last-modified",
  "location",
  "retry-after",
  "vary",
];

/** A request of the site's page `key` to its handler, for the still encoded `path` below it. */
async function servePage(
  key: string,
  path: string,
  request: Request,
  session: Session,
): Promise<Response> {
  const load = Object.hasOwn(handlers, key) ? handlers[key] : undefined;

  if (!load) return fail("Unknown page.", "notFound");

  let segments: string[];

  try {
    segments = path ? path.split("/").map(decodeURIComponent) : [];
  } catch {
    return fail("Invalid page path.", "invalid");
  }

  // A handler may map segments onto files or URLs of its own, so none of them
  // may step out of where it stands or across a separator.
  if (segments.some(isUnsafeSegment)) return fail("Invalid page path.", "invalid");

  const { default: handler } = await load();

  if (typeof handler !== "function") {
    throw new Error(`The handler module of page "${key}" has no default export function.`);
  }

  const answer = await handler({ request, segments, editor: { login: session.login } });
  const headers = new Headers({ "cache-control": "private, no-store" });

  for (const name of PAGE_HEADERS) {
    const value = answer.headers.get(name);

    if (value !== null) headers.set(name, value);
  }

  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

/** One media file of the library `id`, at the still encoded `path` within it. */
async function serveMedia(
  ctx: RequestContext,
  id: string,
  path: string,
  request: Request,
  url: URL,
): Promise<Response> {
  const libraryId = parseMediaLibrary(clientConfig.media, id);

  if (!libraryId) return fail("Unknown media library.", "notFound");

  let filePath: string;

  try {
    filePath = decodeURIComponent(path);
  } catch {
    return fail("Invalid media path.", "invalid");
  }

  const library = ctx.media(libraryId);
  // A range is what lets a browser play and seek a video or audio file, and
  // Safari will not play one at all without it.
  const range = parseByteRange(request.headers.get("range"));
  const content = await library.readMedia(filePath, range ?? undefined);
  // Kept for good only when the URL names the bytes that came back. The
  // version is what makes the address change with the file, so honouring a `v`
  // the file does not have would pin the wrong bytes in a browser for a year,
  // and a backend that cannot name its bytes gets the short cache rather than
  // a policy resting on the caller's word.
  const addressed = content.version != null && url.searchParams.get("v") === content.version;

  // The version is an entity tag in the word's exact sense: two answers
  // carrying the same one are the same bytes. Sending it is what makes the
  // short cache cheap as well, since the revalidation it ends in comes back
  // as a 304 with no body rather than as the file again.
  const etag = content.version == null ? undefined : `"${content.version}"`;
  // The library is the editor's own repository or bucket, so it is cached per
  // browser and never by a shared proxy. Only the whole file is promised for
  // good, a range or a refusal of one is not the bytes the URL names.
  const caching = (status: number) =>
    status === 416
      ? {}
      : {
          "cache-control":
            addressed && status === 200
              ? "private, max-age=31536000, immutable"
              : "private, max-age=300",
          ...(etag && { etag }),
        };

  if (etag && matchesEtag(request.headers.get("if-none-match"), etag)) {
    // A streamed body would otherwise hold its upstream open until collected.
    if ("body" in content && content.body instanceof ReadableStream) void content.body.cancel();

    return new Response(null, { status: 304, headers: caching(200) });
  }

  // Fetched here rather than redirected to, so the admin's CSP names no git host
  // and the answer can carry the immutable promise, which a destination the
  // provider expires could not. Given up on when the browser is.
  const source =
    "download" in content
      ? await fetchRange(
          (headers) => upstreamFetch(content.download, { headers, signal: request.signal }),
          range,
        )
      : content;
  const status = source.partial?.status ?? 200;

  return new Response(source.body, {
    status,
    headers: {
      // Typed from the name, never from the backend's answer.
      "content-type": servedContentType(filePath),
      "accept-ranges": "bytes",
      ...(source.partial?.contentRange && { "content-range": source.partial.contentRange }),
      // These bytes are served same-origin with the admin's own cookie, so a
      // file opened as a page of its own, an SVG say, gets an opaque origin
      // and no scripts. Embedding ignores this, so previews are unaffected.
      "content-security-policy": "sandbox",
      ...caching(status),
    },
  });
}

/** What an upload's query string carries, checked before any of its body is read. */
const uploadSchema = z.object({
  path: z.string().min(1),
  library: z.string(),
  size: z.coerce.number().pipe(z.int().nonnegative()),
  /** The object id, for a path Git LFS tracks, where it goes into the committed pointer. */
  sha256: z.string().regex(OID).optional(),
  overwrite: z.stringbool().default(false),
});

/** A file uploaded through the server, for a library that commits it rather than a store. */
async function upload(ctx: RequestContext, request: Request, url: URL): Promise<Response> {
  const { data: params } = uploadSchema.safeParse(Object.fromEntries(url.searchParams));

  if (!params) return fail("An upload needs a path, a library and its size.", "invalid");

  const libraryId = parseMediaLibrary(clientConfig.media, params.library);

  if (!libraryId) return fail("Unknown media library.", "notFound");

  const library = ctx.media(libraryId);

  if (params.overwrite) await assertSiteMediaEditable({ library: libraryId, path: params.path });

  // An object store takes every upload straight from the browser.
  if (!library.uploadMedia) {
    return fail("This library takes uploads directly.", "invalid");
  }

  // The library checks the declared size against its limits before reading
  // any of the body, which is then held to that size as it streams through.
  await library.uploadMedia(
    params.path,
    {
      body: readStream(request, params.size),
      size: params.size,
      ...(params.sha256 && { sha256: params.sha256 }),
    },
    params.overwrite,
  );

  return json({ ok: true });
}

async function startLogin(url: URL, subject: string | null): Promise<Response> {
  if (!provider) return fail("This deployment does not sign in.", "invalid");

  const verifier = createVerifier();
  const redirectUri = callbackUrl(url);
  const returnTo = adminPage(url.searchParams.get(RETURN_PARAM), url);
  const reauth = returnTo != null && new URL(returnTo, url).searchParams.has(SIGNED_IN_PARAM);

  return new Response(null, {
    status: 302,
    headers: [
      ["location", authorizationUrl(provider, redirectUri, await challengeFor(verifier), reauth)],
      // The verifier lives in its own short-lived sealed cookie rather than in
      // `sessionStorage`, so script in the admin can neither read it nor plant one.
      [
        "set-cookie",
        loginCookie(
          url,
          await issue(
            "oauth-login",
            { verifier, returnTo } satisfies Login,
            sessionSecret(provider, subject),
            LOGIN_MAX_AGE_MS,
          ),
        ),
      ],
    ],
  });
}

async function completeLogin(
  request: Request,
  url: URL,
  subject: string | null,
): Promise<Response> {
  if (!provider) return fail("This deployment does not sign in.", "invalid");

  const secret = sessionSecret(provider, subject);
  const cookie = readCookie(request.headers.get("cookie"), LOGIN_COOKIE);
  const login = cookie ? await verify("oauth-login", cookie, secret, loginSchema) : null;
  const params = url.searchParams;

  // The callback has to belong to the sign-in this browser started, and the
  // challenge is what says so, for a refusal as much as for a code. Checked
  // first, so a forged callback costs a hash instead of an outbound request
  // against the budget that bounds them.
  if (!login || params.get("state") !== (await challengeFor(login.verifier))) {
    throw new SignInFailure("expired");
  }

  const code = params.get("code");

  // The provider answers a refusal with `error` in place of a code.
  if (!code) throw new SignInFailure("denied");

  const session = await limited(exchanges, "all", tooManySignIns, () =>
    exchangeCode(provider, code, callbackUrl(url), login.verifier),
  );

  return endSignIn(
    url,
    login.returnTo ?? cmsPath("/"),
    sessionCookie(url, await issueSession(session, secret)),
  );
}

/**
 * A page of the admin as a path and query, or undefined for anything else, so
 * that a sign-in link can never make the callback redirect off the admin.
 */
function adminPage(value: string | null, url: URL): string | undefined {
  if (!value?.startsWith("/")) return undefined;

  // A path like `//host` or `/\host` parses to another origin.
  const target = new URL(value, url.origin);
  const inAdmin =
    isWithinPath(target.pathname, serverConfig.root) && !isWithinPath(target.pathname, apiPath);

  return target.origin === url.origin && inAdmin ? target.pathname + target.search : undefined;
}

/** Operations of a batch, before anything has been checked about each one. */
const batchSchema = z.array(z.object({ op: z.unknown(), input: z.unknown() })).min(1);

type BatchCall = z.infer<typeof batchSchema>[number];

/**
 * Every operation of a batch against one context, so its lookups are shared. Reads run at once,
 * a batch carrying a write runs in order. Each operation succeeds or fails on its own.
 */
function runBatch(ctx: RequestContext, calls: BatchCall[]): Promise<OperationResult[]> {
  if (calls.every(({ op }) => typeof op === "string" && !isWriteOperation(op))) {
    return Promise.all(calls.map((call) => runOne(ctx, call)));
  }

  return serially(ctx, calls);
}

/** One call at a time, since `Array.fromAsync` awaits each mapped value before the next. */
const serially = (ctx: RequestContext, calls: BatchCall[]): Promise<OperationResult[]> =>
  Array.fromAsync(calls, (call) => runOne(ctx, call));

async function runOne(ctx: RequestContext, { op, input }: BatchCall): Promise<OperationResult> {
  if (typeof op !== "string") {
    return { ok: false, error: { code: "invalid", message: "An operation name is required." } };
  }

  try {
    return { ok: true, data: await dispatch(ctx, op, input ?? {}) };
  } catch (err) {
    return { ok: false, error: failureOf(err) };
  }
}

/**
 * How a thrown failure reads, whether it ends the request or one operation
 * inside a batch. The code is part of it either way: it is what the admin
 * branches on (a merge conflict, a lapsed session), and inside a batch there is
 * no HTTP status left to carry it.
 */
function failureOf(err: unknown): Failure {
  const failure = classify(err);

  if (failure.code === "internal" || failure.code === "upstream") {
    console.error("[astronaut-cms] Request failed:", err);
  }

  return failure;
}

function classify(err: unknown): Failure {
  if (err instanceof HttpError || err instanceof ApiError) {
    return { code: err.code, message: err.message };
  }

  // A precondition the caller sent did not hold, which is a different thing
  // from a branch the provider could not merge.
  if (err instanceof StaleWriteError) return { code: "staleVersion", message: err.message };
  if (err instanceof MergeConflictError) return { code: "mergeConflict", message: err.message };

  if (err instanceof ContentValidationError) {
    return { code: "invalid", message: err.message, validation: err.diagnostics };
  }

  if (err instanceof BodyTooLargeError) return { code: "tooLarge", message: err.message };

  if (err instanceof IncompleteBodyError || err instanceof OAuthError) {
    return { code: "invalid", message: err.message };
  }

  if (isNotFound(err)) return { code: "notFound", message: errorMessage(err, "Not found") };

  // What `upstreamFetch` gives up with when an upstream does not answer in time.
  if (Error.isError(err) && err.name === "TimeoutError") {
    return { code: "upstream", message: "The provider did not answer in time." };
  }

  return { code: "internal", message: errorMessage(err, "Request failed") };
}

function toResponse(err: unknown): Response {
  const failure = failureOf(err);
  const response = json({ error: failure }, ERROR_STATUS[failure.code]);

  // What sends the admin to sign in again, see `apiFetch`.
  if (failure.code === "signedOut") response.headers.set(ANSWER_HEADER, SIGNED_OUT);

  return response;
}
