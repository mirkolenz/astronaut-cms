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
import { sha256Schema } from "@/server/lfs";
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
  revokeToken,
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
import type { ErrorCode, Failure } from "@/shared/errors";

/** An RPC body is entry data, which is text. A media upload takes its own route. */
const MAX_RPC_BYTES = 4 * 1024 * 1024;

/** Carries the PKCE verifier between the redirect out and the redirect back. */
const LOGIN_COOKIE = "astronaut_cms_login";
const LOGIN_MAX_AGE_MS = 10 * 60_000;

/** Set by signing out and cleared by the next sign-in, so the admin does not sign the editor straight back in. */
const SIGNED_OUT_COOKIE = "astronaut_cms_signed_out";

/** Sign-in, the only work an unauthenticated caller can cause, per client address. */
const signIn = new RateLimiter({ requests: 20, windowMs: 60_000, concurrency: 4 });

/** Code exchanges, which call the provider, charged to everybody at once and behind {@link signIn}. */
const exchanges = new RateLimiter({ requests: 120, windowMs: 60_000, concurrency: 16 });

/** Operations per editor, well above what a person produces, to bound a runaway agent loop. */
const rpc = new RateLimiter({ requests: 300, windowMs: 60_000, concurrency: 12 });

/** Uploads per editor, apart from {@link rpc} so they do not take the slots operations need. */
const uploads = new RateLimiter({ requests: 300, windowMs: 60_000, concurrency: 4 });

/** Media reads per editor. No concurrency ceiling, since a grid asks for every thumbnail at once and an image does not retry. */
const mediaReads = new RateLimiter({ requests: 1200, windowMs: 60_000 });

/** The assistant's relay, which exists only where the assistant does. */
const assistant = serverConfig.ai && createRelay(serverConfig.ai);

const tooManyRequests = (_reason: string, retryAfter: number) =>
  new HttpError("Too many requests. Wait a moment and try again.", "rateLimited", { retryAfter });

/** Ends a sign-in, which the admin is told of only as one of a closed set of reasons. */
class SignInFailure extends Error {
  readonly reason: SignInError;

  constructor(reason: SignInError) {
    super(reason);
    this.reason = reason;
  }
}

const tooManySignIns = () => new SignInFailure("busy");

/** For the sign-in steps, which answer a failure as a response rather than throw it. */
const fail = (message: string, code: ErrorCode): Response =>
  toResponse(new HttpError(message, code));

/** Path of the CMS API, which is also where its cookies apply, so they never reach the site's or the admin's pages. */
const apiPath = joinUrl(serverConfig.root, API_BASE);

/** One of the CMS's cookies, scoped to its API, or the expired form of it without a value. */
const apiCookie =
  (name: string, maxAgeMs: number, sameSite: "Strict" | "Lax" = "Strict") =>
  (url: URL, value?: string, lifetimeMs = maxAgeMs): string =>
    cmsCookie({ name, url, path: apiPath, value, maxAgeMs: lifetimeMs, sameSite });

/** The session cookie, or the expired form of it that signing out sets. */
const sessionCookie = apiCookie(SESSION_COOKIE, serverConfig.session.maxAgeMs);

/** The signed-out marker, or the expired form of it that signing in sets. */
const signedOutCookie = apiCookie(SIGNED_OUT_COOKIE, serverConfig.session.maxAgeMs);

/** The sign-in cookie, or the expired form of it every callback sets, since a verifier is spent on one code. */
const loginCookie = apiCookie(LOGIN_COOKIE, LOGIN_MAX_AGE_MS, "Lax");

/** The session cookie carrying `session`, which lapses with the token inside it, however often it is renewed. */
async function issueSession(url: URL, session: Session, secret: string): Promise<string> {
  const lifetimeMs = session.signedInAt + serverConfig.session.maxAgeMs - Date.now();

  return sessionCookie(url, await issue("session", session, secret, lifetimeMs), lifetimeMs);
}

/** The CMS's own path for a path under its root, which is what every redirect of the admin names. */
const cmsPath = (path: string): string =>
  conformPath(joinUrl(serverConfig.root, path), serverConfig.trailingSlash);

const site = serverConfig.siteOrigin ? new URL(serverConfig.siteOrigin) : null;

/** The request's URL with the scheme `site` gives its host, since a TLS-terminating proxy may pass on plain http. */
function adminUrl(url: URL): URL {
  if (!site || !provider || site.host !== url.host) return url;

  const resolved = new URL(site.origin);
  resolved.pathname = url.pathname;
  resolved.search = url.search;

  return resolved;
}

const callbackUrl = (url: URL): string => new URL(cmsPath(API_CALLBACK), url.origin).href;

/** What the session cookie's key is derived from, so rotating the client secret ends every session. JSON, so no combination collides. */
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

/** `astro dev` has no provider and so no sign-in: the editor is whoever reaches it on a loopback name, since a DNS name can be rebound. */
const LOCAL_SESSION: Session = { id: 0, token: "", login: "local", signedInAt: 0 };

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
  subject: string | null,
): Promise<{ kind: "sealed"; session: Session; secret: string } | Unauthenticated> {
  const raw = readCookie(request.headers.get("cookie"), SESSION_COOKIE);

  // No cookie, no work, and no way to learn from the answer whether the deployment is configured.
  if (!raw) return { kind: "anonymous" };

  let secret: string;
  try {
    secret = sessionSecret(provider, subject);
  } catch (err) {
    // A deployment without its secret cannot have issued this cookie, so the sender learns nothing.
    return { kind: "misconfigured", error: describeFailure(err) };
  }

  const session = await verify("session", raw, secret, sessionSchema);

  return session ? { kind: "sealed", session, secret } : { kind: "anonymous" };
}

/** Who a request is from and whether they may still act: the session renewed and re-checked where due, its cookie re-issued once. */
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

  const cookie = session === stored ? undefined : await issueSession(url, session, secret);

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
  const cookies = request.headers.get("cookie");

  return {
    loginUrl: cmsPath(API_LOGIN),
    // Suppressed while a sign-in is in flight and after a sign-out, so a browser dropping the cookie finds no redirect loop.
    autoLogin:
      readCookie(cookies, LOGIN_COOKIE) == null && readCookie(cookies, SIGNED_OUT_COOKIE) == null,
    ...("error" in authenticated && { error: authenticated.error }),
    ...(authenticated.kind === "session" && {
      config: clientConfig,
      editor: { actor: editorActor(authenticated.session), login: authenticated.session.login },
    }),
  };
}

const hardening = Object.entries(HARDENING_HEADERS);

/** The whole API for one request, `clientAddress` being the caller's as the adapter determined it. */
export async function handle(request: Request, clientAddress?: string): Promise<Response> {
  const response = await answer(request, clientAddress).catch(toResponse);

  for (const [name, value] of hardening) response.headers.set(name, value);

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

  if (originError) throw new HttpError(originError, "internal");

  const path = withoutTrailingSlash(url.pathname.slice(apiPath.length));

  // Before anything else, so a request that went around the proxy reaches nothing.
  const subject = await proxySubject(request);

  // Both sign-in steps share a budget and are navigations, so a failure lands on the admin, not on JSON.
  const signingIn = (step: () => Promise<Response>): Promise<Response> =>
    limited(signIn, clientAddress ?? "anonymous", tooManySignIns, step).catch((err: unknown) =>
      endSignIn(
        url,
        `${cmsPath("/")}?${new URLSearchParams({ [ERROR_PARAM]: signInFailure(err) })}`,
      ),
    );

  // The one cross-site request taken, since the sign-in cookie vouches for it.
  if (path === "/callback" && request.method === "GET") {
    return signingIn(() => completeLogin(request, url, subject));
  }

  if (!isSameOrigin(request, url))
    throw new HttpError("Cross-origin request blocked.", "forbidden");

  if (path === "/login" && request.method === "GET")
    return signingIn(() => startLogin(url, subject));

  // A POST, so no page can sign an editor out by navigation, and ahead of `authenticate` so it works for any session.
  if (path === "/logout" && request.method === "POST") return signOut(request, url, subject);

  const authenticated = await authenticate(request, url, subject);
  const response = await route(path, request, url, authenticated).catch(toResponse);

  // A long stream is when a token lapses mid-request, so even a failed answer carries the renewal.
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

/** Either half of the sign-in dance, ended with a redirect that tears up the verifier cookie, so one code redeems once. */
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

  // The token as well as the cookie, so the grant ends here. `local` has no provider and no token.
  if (sealed && sealed.kind === "sealed") await revokeToken(provider, sealed.session.token);

  // Media the browser keeps under its versioned URL goes with the session.
  const response = Response.json(
    { ok: true },
    { headers: { "set-cookie": sessionCookie(url), "clear-site-data": '"cache"' } },
  );

  response.headers.append("set-cookie", signedOutCookie(url, "1"));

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

  if (page) {
    return limited(rpc, session.login, tooManyRequests, () =>
      servePage(page.key ?? "", page[0] ?? "", request, session),
    );
  }

  const ctx = createContext(session);

  if (path === "/rpc" && request.method === "POST") {
    const { data: calls } = batchSchema.safeParse(await readJson(request, MAX_RPC_BYTES));

    if (!calls) throw new HttpError("A batch of operations is required.", "invalid");

    if (calls.length > MAX_BATCH_OPS) {
      throw new HttpError(`A batch may carry at most ${MAX_BATCH_OPS} operations.`, "invalid");
    }

    // Reads run at once, a batch carrying a write in order, and each operation fails on its own.
    const reads = calls.every(({ op }) => typeof op === "string" && !isWriteOperation(op));
    const results = await limited(
      rpc,
      session.login,
      tooManyRequests,
      () =>
        reads
          ? Promise.all(calls.map((call) => runOne(ctx, call)))
          : Array.fromAsync(calls, (call) => runOne(ctx, call)),
      calls.length,
    );

    return Response.json(results);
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

  const library = ctx.media(libraryId);
  // Safari will not play audio or video without a range.
  const range = parseByteRange(request.headers.get("range"));
  const version = url.searchParams.get("v") ?? undefined;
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
      "content-type": servedContentType(filePath),
      "accept-ranges": "bytes",
      ...(source.partial?.contentRange && { "content-range": source.partial.contentRange }),
      // Same-origin bytes opened as a page of their own, an SVG say, get an opaque origin and no scripts.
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
  if (!provider) return fail("This deployment does not sign in.", "invalid");

  const verifier = createVerifier();
  const redirectUri = callbackUrl(url);
  const returnTo = adminPage(url.searchParams.get(RETURN_PARAM), url);
  const reauth = returnTo != null && new URL(returnTo, url).searchParams.has(SIGNED_IN_PARAM);

  return new Response(null, {
    status: 302,
    headers: [
      ["location", authorizationUrl(provider, redirectUri, await challengeFor(verifier), reauth)],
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

  // The callback has to belong to the sign-in this browser started, checked first so a forged one costs a hash.
  if (!login || params.get("state") !== (await challengeFor(login.verifier))) {
    throw new SignInFailure("expired");
  }

  const code = params.get("code");

  // The provider answers a refusal with `error` in place of a code.
  if (!code) throw new SignInFailure("denied");

  const session = await limited(exchanges, "all", tooManySignIns, () =>
    exchangeCode(provider, code, callbackUrl(url), login.verifier),
  );

  return endSignIn(url, login.returnTo ?? cmsPath("/"), await issueSession(url, session, secret));
}

/** A page of the admin as a path and query, or undefined, so a sign-in link cannot redirect off the admin. */
function adminPage(value: string | null, url: URL): string | undefined {
  if (!value?.startsWith("/")) return undefined;

  // A path like `//host` or `/\host` parses to another origin.
  const target = new URL(value, url.origin);
  const inAdmin =
    isWithinPath(target.pathname, serverConfig.root) && !isWithinPath(target.pathname, apiPath);

  return target.origin === url.origin && inAdmin ? target.pathname + target.search : undefined;
}

/** Operations of a batch, before anything has been checked about each one. */
const batchSchema = z
  .array(
    z.object({
      op: z.unknown(),
      input: z.unknown(),
      /** Whether the assistant's tools made the call. Taken at its word, the review guarding editors rather than against them. */
      assistant: z.boolean(),
    }),
  )
  .min(1);

type BatchCall = z.infer<typeof batchSchema>[number];

async function runOne(
  ctx: RequestContext,
  { op, input, assistant }: BatchCall,
): Promise<OperationResult> {
  if (typeof op !== "string") {
    return { ok: false, error: { code: "invalid", message: "An operation name is required." } };
  }

  try {
    // A batch carrying a write runs in order, so this holds for the whole operation.
    ctx.storage.byAssistant = assistant;

    return { ok: true, data: await dispatch(ctx, op, input ?? {}) };
  } catch (err) {
    return { ok: false, error: failureOf(err) };
  }
}

/** How a thrown failure reads, ending the request or one operation of a batch, whose code is what the admin branches on. */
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
