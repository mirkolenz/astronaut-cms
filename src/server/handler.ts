/**
 * The whole CMS server, as one handler over Web `Request` and `Response`.
 * `endpoint.ts` is the thin Astro route around it. It reads only the build-time
 * config and `astro:env`, which every adapter provides, so it runs unchanged on
 * Node, serverless functions and Workers.
 *
 * Everything the browser can reach is here, and it is a short list: find out
 * whether there is a session, start one, end one, run one named operation, and
 * move media bytes. Content, media and the changeset are all the single `rpc`
 * path into {@link dispatch}, so the reachable surface is the operation registry
 * rather than one route per thing the CMS happens to do.
 */
import { z } from "zod";
import {
  client as clientConfig,
  pages,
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
  SIGNED_OUT,
  type SessionState,
  type SignInError,
} from "@/shared/auth";
import { isWriteOperation } from "@/shared/operations";
import { ContentValidationError, type Diagnostic } from "@/shared/diagnostics";
import { BodyTooLargeError, HARDENING_HEADERS, parseByteRange, readStream } from "@/shared/http";
import { fetchRange } from "@/server/ranges";
import { OID } from "@/server/lfs";
import { mediaOriginError, parseMediaLibrary, servedContentType } from "@/shared/media";
import { conformTrailingSlash, isWithinPath, joinUrl, withoutTrailingSlash } from "@/shared/url";
import { RateLimiter, limited } from "@/shared/rate-limit";
import { Coalesced } from "@/shared/coalesce";
import { relay, relayLimiter } from "@/ai/handler";
import { createContext, type RequestContext } from "@/server/context";
import { proxySubject } from "@/server/access-proxy";
import { HttpError, readJson } from "@/server/errors";
import { MergeConflictError, StaleWriteError, isNotFound } from "@/server/storage/types";
import { dispatch, type OperationError, type OperationResult } from "@/server/operations";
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
  isLoopback,
  isSameOrigin,
  issue,
  loginSchema,
  needsRefresh,
  readCookie,
  sessionSchema,
  verify,
  type Login,
  type Session,
} from "@/server/session";
import { errorMessage } from "@/shared/errors";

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
 * Operations and uploads per editor, well above what a person produces, to
 * bound a runaway agent loop or a compromised tab.
 */
const rpc = new RateLimiter({ requests: 300, windowMs: 60_000, concurrency: 12 });

/** Media reads per editor, higher since a media page asks for a thumbnail per file. */
const mediaReads = new RateLimiter({ requests: 1200, windowMs: 60_000, concurrency: 24 });

/** The assistant's config with its per-editor limits, which exist only where the assistant does. */
const assistant = serverConfig.ai && {
  ai: serverConfig.ai,
  limiter: relayLimiter(serverConfig.ai),
};

const tooManyRequests = () => new HttpError("Too many requests. Wait a moment and try again.", 429);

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

function fail(message: string, status: number, validation?: Diagnostic[]): Response {
  return json({ error: { message, ...(validation && { validation }) } }, status);
}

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
  (name: string, maxAgeMs: number) =>
  (url: URL, value?: string): string =>
    cmsCookie({ name, url, path: apiPath, value, maxAgeMs });

/** The session cookie, or the expired form of it that signing out sets. */
const sessionCookie = apiCookie(SESSION_COOKIE, serverConfig.session.maxAgeMs);

/** The signed-out marker, or the expired form of it that signing in sets. */
const signedOutCookie = apiCookie(SIGNED_OUT_COOKIE, serverConfig.session.maxAgeMs);

/**
 * The sign-in cookie, or the expired form of it every callback sets. A verifier
 * is spent on the one code it was minted for, so it is torn up whichever way the
 * callback ends rather than left to time out.
 */
const loginCookie = apiCookie(LOGIN_COOKIE, LOGIN_MAX_AGE_MS);

/** The token inside it, whose own `exp` matches the cookie's `Max-Age`. */
const issueSession = (session: Session, secret: string): Promise<string> =>
  issue("session", session, secret, serverConfig.session.maxAgeMs);

/** The CMS's own absolute URL for a path under its root. */
function cmsUrl(url: URL, path: string): string {
  return conformTrailingSlash(
    new URL(joinUrl(serverConfig.root, path), url.origin).href,
    serverConfig.trailingSlash,
  );
}

/**
 * What the session cookie's key is derived from (HKDF, see `sealingKey`).
 *
 * Above all the OAuth client secret the deployment already holds: it is high
 * entropy, server-only, identical across every instance, and stable across
 * deploys, which is exactly what a cookie key has to be, and rotating it, the
 * thing you do on compromise anyway, invalidates every session with it.
 *
 * Beside it go the provider, instance and repository, so a session is only
 * good for the deployment that issued it, even where one OAuth app serves
 * several, and who the access proxy says is asking, so a session started under
 * one identity at the proxy, or before there was one, does not decrypt under
 * another. JSON, so no combination can be spelled to collide with another.
 */
function sessionSecret(provider: ProviderConfig, subject: string | null): string {
  return JSON.stringify([
    clientSecret(provider),
    provider.provider,
    provider.instanceUrl,
    provider.target,
    subject,
  ]);
}

/** The configured provider, or null when this deployment stores content locally. */
function providerConfig(): ProviderConfig | null {
  const { storage } = serverConfig;

  if (storage.type === "github") {
    return { provider: "github", clientId: storage.clientId, target: storage.repo, scopes: [] };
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

/**
 * `astro dev` against the working tree has no provider and therefore no sign-in:
 * the editor is whoever can reach the dev server on a loopback name. Any other
 * host is refused, since a DNS name can be rebound to this machine by a page
 * the developer happens to have open.
 */
const LOCAL_SESSION: Session = { token: "", login: "local" };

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
  | { kind: "anonymous" }
  /**
   * A real session whose editor no longer has repository access. It still
   * carries the session, because signing out is the one thing such an editor is
   * allowed to do and revoking the provider's token is part of it.
   */
  | { kind: "revoked"; error: string; session: Session }
  | { kind: "misconfigured"; error: string };

/**
 * Who a request is from, and whether they may still act.
 *
 * Linear on purpose: the session is read, renewed if its token has lapsed, and
 * re-checked against the provider if that has not been done lately. Each step
 * replaces the session rather than branching, so the cookie is re-issued once at
 * the end for whatever actually changed.
 */
async function authenticate(
  request: Request,
  url: URL,
  provider: ProviderConfig | null,
  subject: string | null,
): Promise<Authenticated> {
  if (!provider) {
    return isLoopback(url)
      ? { kind: "session", session: LOCAL_SESSION }
      : { kind: "misconfigured", error: "The local CMS only answers on localhost." };
  }

  const raw = readCookie(request, SESSION_COOKIE);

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
  const stored = await verify("session", raw, secret, sessionSchema);

  if (!stored) return { kind: "anonymous" };

  let session = stored;

  if (needsRefresh(session)) {
    const { refreshToken } = session;

    if (!refreshToken) return { kind: "anonymous" };

    // Shared, because both providers rotate the refresh token: the several
    // requests one navigation fires would otherwise each spend the same one, the
    // first would win, and the rest would be handed a token already invalidated.
    const renewed = await refreshes.run(refreshToken, () =>
      refreshSession(provider, refreshToken, session.login),
    );

    if (!renewed) return { kind: "anonymous" };

    // The confirmation carries over: it says this editor still has repository
    // access, which a new token for the same editor does not change.
    session = { ...renewed, ...(session.checkedAt != null && { checkedAt: session.checkedAt }) };
  }

  if (
    session.checkedAt == null ||
    session.checkedAt + serverConfig.session.accessCheckMs <= Date.now()
  ) {
    const { error, at } = await checkAccess(provider, session.token);

    if (error) return { kind: "revoked", error, session };

    session = { ...session, checkedAt: at };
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

/** Refresh token to the session that replaced it. */
const refreshes = new Coalesced<Session | null>(REFRESH_TTL_MS);

/**
 * Whether this token may still be used.
 *
 * Every call the CMS makes on the editor's own token is re-decided by the
 * provider, so for the repository a stale session is already harmless. The
 * surfaces that are not are the reason this exists: the assistant relay and an
 * object-store media library both spend the *deployment's* credentials and ask
 * the provider nothing, so without this, losing access would still leave someone
 * able to spend the AI account and rewrite the bucket until their cookie expired
 * thirty days later.
 *
 * Called from `authenticate` rather than from a route, so a route added later
 * cannot forget it.
 */
function checkAccess(provider: ProviderConfig, token: string): Promise<AccessCheck> {
  // Fails closed: a provider outage reads as "no longer permitted", which is the
  // right direction for a gate and the same answer signing in would give.
  return checks.run(token, async () => {
    const error = await verifyAccess(provider, token).then(() => undefined, describeFailure);

    return { ...(error && { error }), at: Date.now() };
  });
}

/**
 * Answers the shell's one anonymous question: is there a session, and if so,
 * what is this deployment?
 *
 * The only route that answers without one, which is what lets the admin page be
 * a static shell. An anonymous caller learns whether it is signed in and where
 * to go to change that, and nothing else.
 */
function sessionState(request: Request, url: URL, authenticated: Authenticated): SessionState {
  return {
    loginUrl: cmsUrl(url, API_LOGIN),
    // A provider sends an editor who already granted the app straight back, so
    // the redirect costs no click. Suppressed once a sign-in is in flight, so a
    // browser that drops the session cookie lands on the page rather than in a
    // redirect loop, and after a sign-out. The shell suppresses it too after an error.
    autoLogin:
      readCookie(request, LOGIN_COOKIE) == null && readCookie(request, SIGNED_OUT_COOKIE) == null,
    // A deployment that cannot reach its own secret, or an editor who has lost
    // access, is the one thing worth reporting: both leave someone staring at a
    // sign-in button that will not work.
    ...("error" in authenticated && { error: authenticated.error }),
    ...(authenticated.kind === "session" && { config: clientConfig }),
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
  if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");

  if (!response.headers.has(ANSWER_HEADER)) response.headers.set(ANSWER_HEADER, ANSWERED);

  return response;
}

async function answer(request: Request, clientAddress?: string): Promise<Response> {
  const url = new URL(request.url);
  // The build can only compare the library with `site`, the admin may run on another host.
  const originError =
    clientConfig.media.s3 && mediaOriginError(clientConfig.media.s3.publicUrl, url.origin);

  if (originError) return fail(originError, 500);

  // The injected route only matches below the API path, so it is a prefix.
  const path = withoutTrailingSlash(url.pathname.slice(apiPath.length));

  // Before anything else, the sign-in included, so a request that went around
  // the proxy reaches nothing at all.
  const subject = await proxySubject(request);

  // Both halves of the sign-in dance share a budget: the redirect out mints a
  // state cookie, and only a caller holding one can reach the exchange. Both are
  // navigations, so a failure lands on the admin rather than on a JSON error.
  const signingIn = (step: () => Promise<Response>): Promise<Response> =>
    limited(signIn, clientAddress ?? "anonymous", tooManySignIns, step).catch((err: unknown) => {
      const admin = new URL(cmsUrl(url, "/"));

      admin.searchParams.set(ERROR_PARAM, signInFailure(err));

      return endSignIn(url, admin.href);
    });

  // The provider sending the editor back is the one request another site
  // causes that the CMS takes, since the sign-in cookie vouches for it instead.
  if (path === "/callback") return signingIn(() => completeLogin(request, url, subject));

  // A cookie rides along with any request this origin receives, whoever caused
  // it, a top-level `GET` from another site included, so everything else has to
  // prove the admin itself asked.
  if (!isSameOrigin(request, url)) return fail("Cross-origin request blocked.", 403);

  if (path === "/login") return signingIn(() => startLogin(url, subject));

  const provider = providerConfig();
  const authenticated = await authenticate(request, url, provider, subject);

  // A POST, so a third-party page cannot sign an editor out with a top-level
  // navigation.
  //
  // Ahead of the refusals in `route`, so signing out is the one thing that still
  // works for a session the CMS has otherwise stopped honouring. It sets its own
  // cookies, so a renewed one must not follow them.
  if (path === "/logout" && request.method === "POST") {
    return signOut(url, provider, authenticated);
  }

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

  if (session) headers.append("set-cookie", session);

  return new Response(null, { status: 302, headers });
}

async function signOut(
  url: URL,
  provider: ProviderConfig | null,
  authenticated: Authenticated,
): Promise<Response> {
  // The token as well as the cookie, so the grant ends here rather than
  // whenever it would have lapsed. `local` has no provider and no token.
  if (provider && "session" in authenticated) {
    await revokeSession(provider, authenticated.session);
  }

  const response = json({ ok: true }, 200, { "set-cookie": sessionCookie(url) });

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
    return json(sessionState(request, url, authenticated));
  }

  if (authenticated.kind === "revoked") return fail(authenticated.error, 403);

  // A misconfigured deployment reads as unsigned here; it says why to the shell's
  // probe, not to whoever sent a cookie.
  if (authenticated.kind !== "session") {
    const refusal = fail("Not signed in.", 401);

    refusal.headers.set(ANSWER_HEADER, SIGNED_OUT);

    return refusal;
  }

  const { session } = authenticated;

  // Before the context, which the site's handlers have no use for, and which a
  // runtime without the working tree could not build for local storage.
  if (path.startsWith("/pages/")) {
    return limited(rpc, session.login, tooManyRequests, () =>
      servePage(path.slice("/pages/".length), request, session),
    );
  }

  const ctx = createContext(session);

  if (path === "/rpc" && request.method === "POST") {
    const { data: calls } = batchSchema.safeParse(await readJson(request, MAX_RPC_BYTES));

    if (!calls) return fail("A batch of operations is required.", 400);

    if (calls.length > MAX_BATCH_OPS) {
      return fail(`A batch may carry at most ${MAX_BATCH_OPS} operations.`, 400);
    }

    return json(
      await limited(rpc, session.login, tooManyRequests, () => runBatch(ctx, calls), calls.length),
    );
  }

  if (path.startsWith("/media/") && request.method === "GET") {
    return limited(mediaReads, session.login, tooManyRequests, () =>
      serveMedia(ctx, path.slice("/media/".length), request, url),
    );
  }

  if (path === "/ai/chat/completions" && request.method === "POST") {
    if (!assistant) return fail("The assistant is not configured.", 404);

    return relay({
      request,
      ...assistant,
      models: clientConfig.ai?.models ?? [],
      caller: session.login,
    });
  }

  if (path === "/upload" && request.method === "PUT") {
    return limited(rpc, session.login, tooManyRequests, () => upload(ctx, request, url));
  }

  return fail("Not found.", 404);
}

/** A request of a site's page to its handler, `path` being the page's key followed by the handler's path. */
async function servePage(path: string, request: Request, session: Session): Promise<Response> {
  const [key = "", ...rest] = path.split("/");
  const load = Object.hasOwn(pages, key) ? pages[key] : undefined;

  if (!load) return fail("Unknown page.", 404);

  let segments: string[];

  try {
    segments = rest.map(decodeURIComponent);
  } catch {
    return fail("Invalid page path.", 400);
  }

  const { default: handler } = await load();
  const answer = await handler({ request, segments, editor: { login: session.login } });
  // Copied, since a response the handler fetched has immutable headers.
  const response = new Response(answer.body, answer);

  // The handler's own answer, never a claim about the session.
  response.headers.delete(ANSWER_HEADER);

  return response;
}

/** One media file, `path` being the library id followed by the file's path within it. */
async function serveMedia(
  ctx: RequestContext,
  path: string,
  request: Request,
  url: URL,
): Promise<Response> {
  const [id = "", ...segments] = path.split("/");
  const libraryId = parseMediaLibrary(clientConfig.media, id);

  if (!libraryId) return fail("Unknown media library.", 404);

  let filePath: string;

  try {
    filePath = decodeURIComponent(segments.join("/"));
  } catch {
    return fail("Invalid media path.", 400);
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
  const caching = {
    // The library is the editor's own repository or bucket, so it is cached
    // per browser and never by a shared proxy.
    "cache-control": addressed ? "private, max-age=31536000, immutable" : "private, max-age=300",
    ...(etag && { etag }),
  };

  if (etag && request.headers.get("if-none-match") === etag) {
    // A streamed body would otherwise hold its upstream open until collected.
    if ("body" in content && content.body instanceof ReadableStream) void content.body.cancel();

    return new Response(null, { status: 304, headers: caching });
  }

  // Fetched here rather than redirected to, so the admin's CSP names no git host
  // and the answer can carry the immutable promise, which a destination the
  // provider expires could not.
  const source =
    "download" in content
      ? await fetchRange((headers) => fetch(content.download, { headers }), range)
      : content;

  return new Response(source.body, {
    status: source.partial?.status ?? 200,
    headers: {
      // Typed from the name, never from the backend's answer.
      "content-type": servedContentType(filePath),
      "accept-ranges": "bytes",
      ...(source.partial?.contentRange && { "content-range": source.partial.contentRange }),
      // These bytes are served same-origin with the admin's own cookie, so a
      // file opened as a page of its own, an SVG say, gets an opaque origin
      // and no scripts. Embedding ignores this, so previews are unaffected.
      "content-security-policy": "sandbox",
      ...caching,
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

  if (!params) return fail("An upload needs a path, a library and its size.", 400);

  const libraryId = parseMediaLibrary(clientConfig.media, params.library);

  if (!libraryId) return fail("Unknown media library.", 404);

  const library = ctx.media(libraryId);

  // An object store takes every upload straight from the browser.
  if (!library.uploadMedia) {
    return fail("This library takes uploads directly.", 400);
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
  const provider = providerConfig();

  if (!provider) return fail("This deployment does not sign in.", 400);

  const verifier = createVerifier();
  const redirectUri = cmsUrl(url, API_CALLBACK);
  const returnTo = adminPage(url.searchParams.get(RETURN_PARAM), url);

  return new Response(null, {
    status: 302,
    headers: [
      ["location", authorizationUrl(provider, redirectUri, await challengeFor(verifier))],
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
      ["set-cookie", signedOutCookie(url)],
    ],
  });
}

async function completeLogin(
  request: Request,
  url: URL,
  subject: string | null,
): Promise<Response> {
  const provider = providerConfig();

  if (!provider) return fail("This deployment does not sign in.", 400);

  const secret = sessionSecret(provider, subject);
  const cookie = readCookie(request, LOGIN_COOKIE);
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
    exchangeCode(provider, code, cmsUrl(url, API_CALLBACK), login.verifier),
  );

  return endSignIn(
    url,
    login.returnTo ? new URL(login.returnTo, url.origin).href : cmsUrl(url, "/"),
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
 * Every operation of a batch, against the one context the request built, which
 * is what makes batching worth doing: the repository tree, the file collection
 * containers and whether the draft branch exists are each resolved once for the
 * whole batch rather than once per invocation.
 *
 * Reads run at once. The admin only ever groups calls that were already in
 * flight together, and every one of those caches is a *promise*, so concurrent
 * reads share the lookups instead of repeating them. Batching would otherwise
 * buy an invocation by turning a navigation's latency from the slowest call into
 * the sum of them. A write makes order matter, so a batch carrying one runs in
 * the order it was sent.
 *
 * Each operation is answered on its own either way. A batch is a way to spend
 * one invocation instead of five, not a transaction, and one failing does not
 * mean the rest should not run.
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
    return { ok: false, error: { status: 400, message: "An operation name is required." } };
  }

  try {
    return { ok: true, data: await dispatch(ctx, op, input ?? {}) };
  } catch (err) {
    return { ok: false, error: errorOf(err) };
  }
}

/**
 * How a thrown failure reads, whether it ends the request or one operation
 * inside a batch. The status is part of it either way: it is what the admin
 * branches on (a merge conflict, a lapsed session), and inside a batch there is
 * no HTTP status left to carry it.
 */
function errorOf(err: unknown): OperationError {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  // 412 rather than 409: the caller sent a precondition and it did not hold,
  // which is a different thing from a branch the provider could not merge.
  if (err instanceof StaleWriteError) return { status: 412, message: err.message };
  if (err instanceof MergeConflictError) return { status: 409, message: err.message };

  if (err instanceof ContentValidationError) {
    return { status: 422, message: err.message, validation: err.diagnostics };
  }

  if (err instanceof BodyTooLargeError) return { status: 413, message: err.message };
  if (err instanceof OAuthError) return { status: 400, message: err.message };
  if (isNotFound(err)) return { status: 404, message: errorMessage(err, "Not found") };

  console.error("[astronaut-cms] Request failed:", err);

  return { status: 500, message: errorMessage(err, "Request failed") };
}

function toResponse(err: unknown): Response {
  const { status, message, validation } = errorOf(err);

  return fail(message, status, validation);
}
