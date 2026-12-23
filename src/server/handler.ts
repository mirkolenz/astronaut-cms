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
  ASSISTANT_HEADER,
  matchesEtag,
  parseByteRange,
  readStream,
  sandboxedHeaders,
} from "@/shared/http";
import { fetchRange } from "@/server/ranges";
import { sha256Schema } from "@/server/lfs";
import { mediaOriginError, parseMediaLibrary, servedContentType } from "@/shared/media";
import { cmsPath, isLoopback, isWithinPath, joinUrl, withoutTrailingSlash } from "@/shared/url";
import { networkOf, RateLimiter } from "@/shared/rate-limit";
import { Coalesced } from "@/shared/coalesce";
import { createRelay } from "@/ai/handler";
import { createContext, type RequestContext } from "@/server/context";
import { AdminAccessError, adminRequest } from "@/server/access-proxy";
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
  revokeToken,
  verifyAccess,
  type ProviderConfig,
} from "@/server/oauth";
import {
  createCookies,
  editorActor,
  isSameOrigin,
  needsRefresh,
  sealingKey,
  type Session,
} from "@/server/session";
import type { DevBranch } from "@/server/storage/dev-branch";
import type { ErrorCode, Failure } from "@/shared/errors";

/** An RPC body is entry data, which is text. A media upload takes its own route. */
const MAX_RPC_BYTES = 4 * 1024 * 1024;

const MAX_RETURN_BYTES = 2048;
const stateSchema = z.base64url().length(43);

/** Sign-in, the only work an unauthenticated caller can cause, per client network. */
const signIn = new RateLimiter(20);

/** Code exchanges, which call the provider, charged to everybody at once and behind {@link signIn}. */
const exchanges = new RateLimiter(120);

/** Code exchanges of one known browser, spent ahead of {@link exchanges}, so a flood of others cannot lock it out. */
const knownExchanges = new RateLimiter(5);

// Bound log volume per reason and instance. Never include request data or provider errors.
const securityLogs = new RateLimiter(5);

function logSecurity(
  event: "signInFailed" | "signedOut" | "forbidden" | "rateLimited" | "invalidClientAddress",
  reason?: SignInError | "signIn" | AdminAccessError["reason"],
): void {
  if (securityLogs.count(reason ?? event)) return;

  console.warn({ source: "astronaut-cms", event, reason });
}

/** The assistant's relay, which exists only where the assistant does. */
const assistant = serverConfig.ai && createRelay(serverConfig.ai);

/** Ends a sign-in, which the admin is told of only as one of a closed set of reasons. */
class SignInFailure extends Error {
  readonly reason: SignInError;

  constructor(reason: SignInError) {
    super(reason);
    this.reason = reason;
  }
}

/** For the sign-in steps, which answer a failure as a response rather than throw it. */
const fail = (message: string, code: ErrorCode): Response =>
  toResponse(new HttpError(message, code));

/** Path of the CMS API, which is also where its cookies apply, so they never reach the site's or the admin's pages. */
const apiPath = joinUrl(serverConfig.root, API_BASE);

const cookies = createCookies(apiPath, serverConfig.session);

/** Counts a code exchange and returns zero, or the seconds to wait if refused. */
async function countExchange(token: string | undefined, key: Uint8Array): Promise<number> {
  const known = token && (await cookies.knownBrowser.verify(key, token));

  if (known && !knownExchanges.count(known.browser)) return 0;

  return exchanges.count("all");
}

const homePath = cmsPath(serverConfig, "/");
const loginPath = cmsPath(serverConfig, API_LOGIN);
const callbackPath = cmsPath(serverConfig, API_CALLBACK);
const callbackUrl = (url: URL): string => new URL(callbackPath, url.origin).href;

/** Bind all cookies to this deployment and proxy identity with one key per request. */
function sessionKey(provider: ProviderConfig, url: URL, subject: string | null): Uint8Array {
  return sealingKey(
    JSON.stringify([
      clientSecret(provider),
      provider.provider,
      provider.clientId,
      provider.instanceUrl,
      provider.target,
      url.origin,
      subject,
    ]),
  );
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

/** A request without a usable session, told apart for the same reason as in {@link Authenticated}. */
type Unauthenticated = { kind: "anonymous" } | { kind: "misconfigured"; error: string };

/** What a request turned out to be. `misconfigured` stays apart from `anonymous` so the sign-in page can say why nobody can sign in. */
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

/** The session the cookie carries as sealed, before the provider is asked about it, which is all signing out needs. */
async function unseal(
  request: Request,
  provider: ProviderConfig,
  url: URL,
  subject: string | null,
): Promise<{ kind: "sealed"; session: Session; key: Uint8Array } | Unauthenticated> {
  const raw = cookies.session.read(request);

  // No cookie, no work, and no way to learn from the answer whether the deployment is configured.
  if (!raw) return { kind: "anonymous" };

  let key: Uint8Array;

  try {
    key = sessionKey(provider, url, subject);
  } catch (err) {
    // A deployment without its secret cannot have issued this cookie, so the sender learns nothing.
    return { kind: "misconfigured", error: describeFailure(err) };
  }

  const session = await cookies.session.verify(key, raw);

  return session ? { kind: "sealed", session, key } : { kind: "anonymous" };
}

/** Who a request is from and whether they may still act: the session renewed and re-checked where due, its cookie re-issued once. */
async function authenticate(
  request: Request,
  url: URL,
  subject: string | null,
  local?: DevBranch,
): Promise<Authenticated> {
  if (!provider && !isLoopback(url)) {
    return { kind: "misconfigured", error: "The local CMS only answers on localhost." };
  }

  if (cookies.signedOut.read(request)) return { kind: "anonymous" };

  // `astro dev` has no provider: the editor is whoever reaches it on a loopback name, since a DNS name can be rebound.
  if (!provider) {
    const login = local?.login ?? "local";

    return { kind: "session", session: { id: 0, token: "", signedInAt: 0, login, local } };
  }

  const sealed = await unseal(request, provider, url, subject);

  if (sealed.kind !== "sealed") return sealed;

  const { session: stored, key } = sealed;
  let session = stored;

  if (needsRefresh(session)) {
    const { refreshToken } = session;

    if (!refreshToken) return { kind: "anonymous" };

    // Shared, since both providers rotate the refresh token and one navigation fires several requests.
    const renewed = await refreshes.run(refreshToken, () =>
      refreshSession(provider, refreshToken, session),
    );

    if (!renewed) return { kind: "anonymous" };

    // The access confirmation carries over, a new token not changing it.
    session = { ...renewed, ...(session.checkedAt != null && { checkedAt: session.checkedAt }) };
  }

  const { accessCheckMs } = serverConfig.session;
  const checkedAt = session.checkedAt ?? 0;

  if (checkedAt + accessCheckMs <= Date.now()) {
    const check = await checkAccess(provider, session.token);

    if (check.error) return { kind: "revoked", error: check.error };

    if ("failure" in check) {
      // An unknown token is a lapsed session. An outage keeps the last good check for one more window.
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

  const cookie = session === stored ? undefined : await cookies.session.issue(url, key, session);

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

/** Whether this token may still be used. Only a definite refusal is an `error`, anything else a `failure`. */
async function checkAccess(provider: ProviderConfig, token: string): Promise<AccessCheck> {
  try {
    return await checks.run(token, async () => {
      try {
        return { at: Date.now(), actor: editorActor(await verifyAccess(provider, token)) };
      } catch (err) {
        if (err instanceof AccessDeniedError) return { error: err.message, at: Date.now() };

        throw err;
      }
    });
  } catch (failure) {
    return { failure, at: Date.now() };
  }
}

/** Whether there is a session and, if so, what this deployment is. The only route that answers without one. */
function sessionState(request: Request, authenticated: Authenticated): SessionState {
  return {
    loginUrl: loginPath,
    // Suppressed while a sign-in is in flight and after a sign-out, so a browser dropping the cookie finds no redirect loop.
    autoLogin: !cookies.login.read(request) && !cookies.signedOut.read(request),
    ...("error" in authenticated && { error: authenticated.error }),
    ...(authenticated.kind === "session" && {
      config: clientConfig,
      editor: { actor: editorActor(authenticated.session), login: authenticated.session.login },
    }),
  };
}

const hardening = Object.entries(HARDENING_HEADERS);

/** Apply the same access checks and bounded security logging to admin pages and the API. */
export async function guardAdminPage(request: Request): Promise<Response | undefined> {
  try {
    await adminRequest(request);

    return undefined;
  } catch (error) {
    if (!(error instanceof AdminAccessError)) throw error;

    return new Response(failureOf(error).message, {
      status: ERROR_STATUS.forbidden,
      headers: { ...HARDENING_HEADERS, "cache-control": "private, no-store" },
    });
  }
}

/** The whole API for one request, `clientAddress` being the caller's as the adapter determined it, `local` set by `astro dev`. */
export async function handle(
  request: Request,
  clientAddress?: string,
  local?: DevBranch,
): Promise<Response> {
  const response = await answer(request, clientAddress, local).catch(toResponse);

  for (const [name, value] of hardening) response.headers.set(name, value);

  if (!response.headers.has("cache-control")) {
    response.headers.set("cache-control", "private, no-store");
  }

  if (!response.headers.has(ANSWER_HEADER)) response.headers.set(ANSWER_HEADER, ANSWERED);

  return response;
}

async function answer(
  request: Request,
  clientAddress?: string,
  local?: DevBranch,
): Promise<Response> {
  const { url, subject } = await adminRequest(request);
  // The adapter may supply an origin the build could not check.
  const originError =
    clientConfig.media.s3 && mediaOriginError(clientConfig.media.s3.publicUrl, url.origin);

  if (originError) throw new HttpError(originError, "internal");

  const path = withoutTrailingSlash(url.pathname.slice(apiPath.length));

  // Only the provider's callback can arrive cross-site. The sign-in cookie vouches for it.
  const callback = path === "/callback" && request.method === "GET";

  if (!callback && !isSameOrigin(request, url)) {
    throw new HttpError("Cross-origin request blocked.", "forbidden");
  }

  if (callback || (path === "/login" && request.method === "GET")) {
    const retryAfter = signInWait(request.headers, clientAddress);

    if (retryAfter) return signInLimited(url, retryAfter);

    try {
      return callback ? await completeLogin(request, url, subject) : await startLogin(url, subject);
    } catch (err) {
      const reason = signInFailure(err);
      logSecurity("signInFailed", reason);

      return endSignIn(url, `${homePath}?${new URLSearchParams({ [ERROR_PARAM]: reason })}`);
    }
  }

  // A POST, so no page can sign an editor out by navigation, and ahead of `authenticate` so it works for any session.
  if (path === "/logout" && request.method === "POST") return signOut(request, url, subject);

  const authenticated = await authenticate(request, url, subject, local);
  const response = await route(path, request, url, authenticated).catch(toResponse);

  // A long stream is when a token lapses mid-request, so even a failed answer carries the renewal.
  if (authenticated.kind === "session" && authenticated.cookie) {
    response.headers.append("set-cookie", authenticated.cookie);
  }

  return response;
}

/** Only charge the sign-in budget for a potential top-level navigation. */
function signInWait(headers: Headers, clientAddress?: string): number {
  const destination = headers.get("sec-fetch-dest");
  const mode = headers.get("sec-fetch-mode");

  if (
    (destination && destination !== "document") ||
    (mode && mode !== "navigate") ||
    headers.get("sec-purpose")?.includes("prefetch") ||
    headers.get("purpose") === "prefetch"
  ) {
    throw new HttpError("Sign-in requires a page navigation.", "forbidden");
  }

  const network = networkOf(clientAddress);

  if (!network) logSecurity("invalidClientAddress");

  return signIn.count(network ?? "anonymous");
}

/** Stop the navigation here so a refusal costs no further page load or session probe. */
function signInLimited(url: URL, retryAfter: number): Response {
  logSecurity("rateLimited", "signIn");

  const home = new URL(homePath, url).pathname.replaceAll("&", "&amp;");
  const wait = retryAfter === 1 ? "1 second" : `${retryAfter} seconds`;

  return new Response(
    `<!doctype html><html lang="en"><title>Astronaut CMS</title>
<p>Too many sign-in attempts. Wait ${wait}, then <a href="${home}">return to the admin</a>.</p></html>`,
    {
      status: 429,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "retry-after": String(retryAfter),
        "set-cookie": cookies.login.clear(url),
      },
    },
  );
}

/** Why a sign-in failed, as the admin is told it. */
function signInFailure(err: unknown): SignInError {
  if (err instanceof SignInFailure) return err.reason;
  if (err instanceof AccessDeniedError) return "access";

  return "failed";
}

/** Finish sign-in with a redirect and clear the verifier cookie. */
function endSignIn(url: URL, location: string, session?: string, knownBrowser?: string): Response {
  const headers = new Headers({ location });

  headers.append("set-cookie", cookies.login.clear(url));

  if (session) {
    headers.append("set-cookie", session);
    headers.append("set-cookie", cookies.signedOut.clear(url));
  }

  if (knownBrowser) headers.append("set-cookie", knownBrowser);

  return new Response(null, { status: 302, headers });
}

async function signOut(request: Request, url: URL, subject: string | null): Promise<Response> {
  const sealed = provider && (await unseal(request, provider, url, subject));

  // The token as well as the cookie, so the grant ends here. `astro dev` has no provider and no token.
  if (sealed && sealed.kind === "sealed") await revokeToken(provider, sealed.session.token);

  // Media the browser keeps under its versioned URL goes with the session.
  const response = Response.json(
    { ok: true },
    { headers: { "set-cookie": cookies.session.clear(url), "clear-site-data": '"cache"' } },
  );

  response.headers.append("set-cookie", cookies.signedOut.set(url, "1"));

  return response;
}

async function route(
  path: string,
  request: Request,
  url: URL,
  authenticated: Authenticated,
): Promise<Response> {
  // Answered for anyone, being how the shell asks whether it is signed in.
  if (path === "/session" && request.method === "GET") {
    return Response.json(sessionState(request, authenticated));
  }

  if (authenticated.kind === "revoked") throw new HttpError(authenticated.error, "forbidden");

  // A misconfigured deployment reads as unsigned here and says why only to the shell's probe.
  if (authenticated.kind !== "session") throw new HttpError("Not signed in.", "signedOut");

  const { session } = authenticated;

  // Before the context, which the site's handlers have no use for.
  const page = PAGE_ROUTE.exec({ pathname: path })?.pathname.groups;

  if (page) return servePage(page.key ?? "", page[0] ?? "", request, session);

  // The assistant's calls travel apart from the editor's. Taken at its word, the review guarding editors rather than against them.
  const ctx = createContext(session, request.headers.has(ASSISTANT_HEADER));

  if (path === "/rpc" && request.method === "POST") {
    const { data: calls } = batchSchema.safeParse(await readJson(request, MAX_RPC_BYTES));

    if (!calls) throw new HttpError("A batch of operations is required.", "invalid");

    if (calls.length > MAX_BATCH_OPS) {
      throw new HttpError(`A batch may carry at most ${MAX_BATCH_OPS} operations.`, "invalid");
    }

    // Reads run at once, a batch carrying a write in order, and each operation fails on its own.
    const reads = calls.every(({ op }) => typeof op === "string" && !isWriteOperation(op));
    const results = await (reads
      ? Promise.all(calls.map((call) => runOne(ctx, call)))
      : Array.fromAsync(calls, (call) => runOne(ctx, call)));

    return Response.json(results);
  }

  const media = request.method === "GET" && MEDIA_ROUTE.exec({ pathname: path })?.pathname.groups;

  if (media) return serveMedia(ctx, media.library ?? "", media[0] ?? "", request, url);

  if (assistant && path === "/ai/chat/completions" && request.method === "POST") {
    return assistant(request, session.login);
  }

  if (path === "/upload" && request.method === "PUT") return upload(ctx, request, url);

  throw new HttpError("Not found.", "notFound");
}

/** A site's page: its key, then the path its handler is asked for. */
const PAGE_ROUTE = new URLPattern({ pathname: "/pages/:key{/*}?" });

/** A media file: its library, then its path within it. */
const MEDIA_ROUTE = new URLPattern({ pathname: "/media/:library/*" });

/** A decoded path segment that names more, or other, than one segment. */
const isUnsafeSegment = (segment: string): boolean =>
  segment === "." || segment === ".." || ["/", "\\", "\0"].some((char) => segment.includes(char));

/** What a site's page handler may answer with, caching, cookies and the CMS's own signals staying the CMS's. */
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

  if (!load) throw new HttpError("Unknown page.", "notFound");

  let segments: string[];

  try {
    segments = path ? path.split("/").map(decodeURIComponent) : [];
  } catch {
    throw new HttpError("Invalid page path.", "invalid");
  }

  // A handler may map segments onto files or URLs, so none may step out or across a separator.
  if (segments.some(isUnsafeSegment)) throw new HttpError("Invalid page path.", "invalid");

  const { default: handler } = await load();

  if (typeof handler !== "function") {
    throw new Error(`The handler module of page "${key}" has no default export function.`);
  }

  const reply = await handler({ request, segments, editor: { login: session.login } });
  const headers = new Headers({ "cache-control": "private, no-store" });

  for (const name of PAGE_HEADERS) {
    const value = reply.headers.get(name);

    if (value !== null) headers.set(name, value);
  }

  return new Response(reply.body, {
    status: reply.status,
    statusText: reply.statusText,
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

  if (!libraryId) throw new HttpError("Unknown media library.", "notFound");

  let filePath: string;

  try {
    filePath = decodeURIComponent(path);
  } catch {
    throw new HttpError("Invalid media path.", "invalid");
  }

  const version = url.searchParams.get("v") ?? undefined;

  const library = ctx.media(libraryId);
  // Safari will not play audio or video without a range.
  const range = parseByteRange(request.headers.get("range"));
  const content = await library.readMedia(filePath, range ?? undefined, version);
  // Kept for good only when the URL names the bytes that came back, else a stale `v` would pin wrong bytes for a year.
  const addressed = content.version != null && version === content.version;
  // Two answers with one version are the same bytes, so a revalidation ends in a bodiless 304.
  const etag = content.version == null ? undefined : `"${content.version}"`;
  // Cached per browser and never by a shared proxy, and only the whole file is promised for good.
  const caching = (status: number) =>
    status === 416
      ? {}
      : {
          // Kept a year by a URL that names the bytes it serves.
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

  // Fetched rather than redirected to, so the CSP names no git host and the answer can be immutable.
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
      ...sandboxedHeaders(servedContentType(filePath)),
      "accept-ranges": "bytes",
      ...(source.partial?.contentRange && { "content-range": source.partial.contentRange }),
      ...caching(status),
    },
  });
}

/** What an upload's query string carries, checked before any of its body is read. */
const uploadSchema = z.object({
  path: z.string().min(1),
  library: z.string(),
  size: z.coerce.number().pipe(z.int().nonnegative()),
  /** The object id, which the pointer of a path Git LFS tracks carries. */
  sha256: sha256Schema,
  overwrite: z.stringbool().default(false),
});

/** A file uploaded through the server, for a library that commits it rather than a store. */
async function upload(ctx: RequestContext, request: Request, url: URL): Promise<Response> {
  const { data: params } = uploadSchema.safeParse(Object.fromEntries(url.searchParams));

  if (!params)
    throw new HttpError("An upload needs a path, a library, its size and its SHA-256.", "invalid");

  const libraryId = parseMediaLibrary(clientConfig.media, params.library);

  if (!libraryId) throw new HttpError("Unknown media library.", "notFound");

  const library = ctx.media(libraryId);

  if (params.overwrite) await assertSiteMediaEditable({ library: libraryId, path: params.path });

  // An object store takes every upload straight from the browser.
  if (!library.uploadMedia) throw new HttpError("This library takes uploads directly.", "invalid");

  // A fetch wraps the error of the body it sends, so what was wrong with this one is kept aside.
  let failure: unknown;
  const body = readStream(request, params.size, (error) => (failure = error));

  // The declared size is checked against the limits before the body is read, and held to as it streams.
  try {
    await library.uploadMedia(
      params.path,
      { body, size: params.size, sha256: params.sha256 },
      params.overwrite,
    );
  } catch (error) {
    throw failure ?? error;
  }

  return Response.json({ ok: true });
}

async function startLogin(url: URL, subject: string | null): Promise<Response> {
  const returnTo = adminPage(url.searchParams.get(RETURN_PARAM), url);

  // Without a provider there is nothing to ask, so signing in only ends having signed out.
  if (!provider) {
    return endSignIn(url, returnTo ?? homePath, cookies.session.clear(url));
  }

  const verifier = createVerifier();
  const reauth = returnTo != null && new URL(returnTo, url).searchParams.has(SIGNED_IN_PARAM);
  const location = authorizationUrl(provider, callbackUrl(url), challengeFor(verifier), reauth);
  const key = sessionKey(provider, url, subject);
  const cookie = await cookies.login.issue(url, key, { verifier, returnTo });

  return new Response(null, { status: 302, headers: { location, "set-cookie": cookie } });
}

async function completeLogin(
  request: Request,
  url: URL,
  subject: string | null,
): Promise<Response> {
  if (!provider) return fail("This deployment does not sign in.", "invalid");

  const cookie = cookies.login.read(request);

  if (!cookie) throw new SignInFailure("expired");

  const states = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  const errors = url.searchParams.getAll("error");

  if (
    states.length !== 1 ||
    !stateSchema.safeParse(states[0]).success ||
    codes.length + errors.length !== 1 ||
    !(codes[0] || errors[0])
  ) {
    throw new SignInFailure("expired");
  }

  const key = sessionKey(provider, url, subject);
  const login = await cookies.login.verify(key, cookie);

  if (!login || states[0] !== challengeFor(login.verifier)) {
    throw new SignInFailure("expired");
  }

  const code = codes[0];

  // The provider answers a refusal with `error` in place of a code.
  if (!code) throw new SignInFailure("denied");

  const known = cookies.knownBrowser.read(request);
  const retryAfter = await countExchange(known, key);

  if (retryAfter) return signInLimited(url, retryAfter);

  const session = await exchangeCode(provider, code, callbackUrl(url), login.verifier);
  const sessionCookie = await cookies.session.issue(url, key, session);

  // A fresh id gives the browser a new sign-in budget. Clear old ids when disabled.
  const browser = cookies.knownBrowser.enabled
    ? await cookies.knownBrowser.issue(url, key, { browser: crypto.randomUUID() })
    : known && cookies.knownBrowser.clear(url);

  return endSignIn(url, login.returnTo ?? homePath, sessionCookie, browser);
}

/** A page of the admin as a path and query, or undefined, so a sign-in link cannot redirect off the admin. */
function adminPage(value: string | null, url: URL): string | undefined {
  if (!value?.startsWith("/") || value.length > MAX_RETURN_BYTES) return undefined;

  // A path like `//host` or `/\host` parses to another origin.
  const target = URL.parse(value, url.origin);

  if (!target || target.origin !== url.origin || target.pathname.startsWith("//")) return undefined;

  if (!isWithinPath(target.pathname, serverConfig.root) || isWithinPath(target.pathname, apiPath)) {
    return undefined;
  }

  // URL serialization percent-encodes non-ASCII text, which also takes space in the sealed cookie.
  const path = target.pathname + target.search;

  return path.length <= MAX_RETURN_BYTES ? path : undefined;
}

/** Operations of a batch, before anything has been checked about each one. */
const batchSchema = z
  .array(z.object({ op: z.unknown().optional(), input: z.unknown().optional() }))
  .min(1);

type BatchCall = z.infer<typeof batchSchema>[number];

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

/** How a thrown failure reads, ending the request or one operation of a batch, whose code is what the admin branches on. */
function failureOf(err: unknown): Failure {
  const failure = classify(err);
  const { code } = failure;

  if (code === "signedOut" || code === "forbidden" || code === "rateLimited") {
    logSecurity(code, err instanceof AdminAccessError ? err.reason : undefined);
  } else if (code === "internal" || code === "upstream") {
    console.error("[astronaut-cms] Request failed:", err);
  }

  return failure;
}

function classify(err: unknown): Failure {
  if (err instanceof HttpError || err instanceof ApiError) {
    return { code: err.code, message: err.message };
  }

  if (err instanceof StaleWriteError) return { code: "staleVersion", message: err.message };
  if (err instanceof MergeConflictError) return { code: "mergeConflict", message: err.message };

  if (err instanceof ContentValidationError) {
    return { code: "invalid", message: err.message, validation: err.diagnostics };
  }

  if (err instanceof BodyTooLargeError) return { code: "tooLarge", message: err.message };

  if (err instanceof IncompleteBodyError || err instanceof OAuthError) {
    return { code: "invalid", message: err.message };
  }

  if (isNotFound(err)) return { code: "notFound", message: "Not found" };

  // What `upstreamFetch` gives up with when an upstream does not answer in time.
  if (Error.isError(err) && err.name === "TimeoutError") {
    return { code: "upstream", message: "The provider did not answer in time." };
  }

  // The detail is logged by `failureOf`, and may hold keys or internals the browser has no use for.
  return { code: "internal", message: "Request failed." };
}

function toResponse(err: unknown): Response {
  const failure = failureOf(err);
  const response = Response.json({ error: failure }, { status: ERROR_STATUS[failure.code] });

  if (failure.code === "signedOut") response.headers.set(ANSWER_HEADER, SIGNED_OUT);

  if ((err instanceof HttpError || err instanceof ApiError) && err.retryAfter !== undefined) {
    response.headers.set("retry-after", String(err.retryAfter));
  }

  return response;
}
