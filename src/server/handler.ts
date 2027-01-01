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
import { createRelay } from "virtual:astronaut-cms/server-features";
import {
  ANSWER_HEADER,
  API_BASE,
  API_CALLBACK,
  API_LOGIN,
  API_LOGOUT,
  API_MEDIA,
  API_PAGES,
  API_RPC,
  API_SESSION,
  API_UPLOAD,
  ERROR_PARAM,
  MAX_BATCH_OPS,
  RETURN_PARAM,
  SIGNED_IN_PARAM,
  VERSION,
  type SessionState,
  type SignInError,
} from "@/shared/auth";
import { isWriteOperation } from "@/shared/operations";
import {
  HARDENING_HEADERS,
  ASSISTANT_HEADER,
  matchesEtag,
  parseByteRange,
  readStream,
} from "@/shared/http";
import { fetchRange } from "@/server/ranges";
import { sha256Schema } from "@/server/lfs";
import { parseMediaLibrary, servedContentType } from "@/shared/media";
import { isWithinPath, withoutTrailingSlash } from "@/shared/url";
import { RateLimiter } from "@/shared/rate-limit";
import { createContext, type RequestContext } from "@/server/context";
import { adminUrl, type ProxyIdentity } from "@/server/access-proxy";
import {
  apiPath,
  callbackUrl,
  cookies,
  endSession,
  homePath,
  provider,
  sessionKey,
  signInLimited,
  signInRedirect,
  signInWait,
  toProvider,
  unseal,
} from "@/server/authentication";
import { HttpError, MAX_DATA_BYTES, readJson } from "@/server/errors";
import { failureOf, logSecurity, toResponse } from "@/server/failures";
import {
  answerBy,
  fromAdmin,
  fromAdminPage,
  fromAnyone,
  fromAnySite,
  fromEditor,
  type Arrival,
  type EditorVisit,
  type Groups,
  type Route,
  type Settled,
  type Visit,
} from "@/server/routes";
import { upstreamFetch } from "@/server/upstream";
import { assertSiteMediaEditable, dispatch, type OperationResult } from "@/server/operations";
import { AccessDeniedError, challengeFor, exchangeCode, type ProviderConfig } from "@/server/oauth";
import { editorActor, type SessionKey } from "@/server/session";
import type { DevBranch } from "@/server/storage/dev-branch";

const MAX_RETURN_BYTES = 2048;
const stateSchema = z.base64url().length(43);

/** Code exchanges, which call the provider, charged to everybody at once and behind the per-network sign-in limit. */
const exchanges = new RateLimiter(120);

/** The assistant's relay, which exists only where the assistant does. */
const assistant = serverConfig.ai && createRelay?.(serverConfig.ai);

/** Only a verified session can receive site metadata. */
function sessionState(authenticated: Settled): SessionState {
  if (authenticated.kind === "session") {
    const { session } = authenticated;

    return {
      editor: { actor: editorActor(session), login: session.login },
      config: clientConfig,
    };
  }

  return authenticated.kind === "anonymous"
    ? { editor: null }
    : { editor: null, error: authenticated.kind };
}

/** What every answer carries unless its route decided otherwise. */
const defaultHeaders = Object.entries({
  ...HARDENING_HEADERS,
  "cache-control": "private, no-store",
  [ANSWER_HEADER]: VERSION,
});

/** The whole API for one request, `clientAddress` being the caller's as the adapter determined it, `local` set by `astro dev`. */
export async function handle(
  request: Request,
  clientAddress?: string,
  local?: DevBranch,
): Promise<Response> {
  const response = await answer({ request, clientAddress, local }).catch(toResponse);

  for (const [name, value] of defaultHeaders) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }

  return response;
}

async function answer(caller: Omit<Arrival, "url">): Promise<Response> {
  const url = adminUrl(caller.request);
  const pathname = withoutTrailingSlash(url.pathname);
  const path = isWithinPath(pathname, apiPath)
    ? API_BASE + pathname.slice(apiPath.length)
    : pathname;

  return answerBy(routes, path, { ...caller, url });
}

/** What the CMS answers, each by the guard its route is made with. */
const routes: readonly Route[] = [
  fromAdminPage("GET", API_LOGIN, startSignIn),
  // The provider sends the browser here. The sign-in cookie vouches for it.
  fromAnySite("GET", API_CALLBACK, finishSignIn),
  // A POST, so no page can sign an editor out by navigation, and for any session, even a lapsed one.
  fromAdmin("POST", API_LOGOUT, signOut),
  fromAnyone("GET", API_SESSION, ({ authenticated }) => Response.json(sessionState(authenticated))),
  fromEditor("any", new URLPattern({ pathname: `${API_PAGES}/:key{/*}?` }), servePage),
  fromEditor("POST", API_RPC, runBatch),
  fromEditor("GET", new URLPattern({ pathname: `${API_MEDIA}/:library/*` }), serveMedia),
  fromEditor("PUT", API_UPLOAD, upload),
  ...(assistant
    ? [
        fromEditor("POST", `${API_BASE}/ai/chat/completions`, ({ request, session }) =>
          assistant(request, session.login),
        ),
      ]
    : []),
];

async function startSignIn({ request, url, identity, clientAddress }: Visit): Promise<Response> {
  // A bookmark or typed URL opens the admin, where the visitor can choose to sign in.
  if (request.headers.get("sec-fetch-site") === "none") return signInRedirect(homePath);

  const retryAfter = signInWait(clientAddress);

  if (retryAfter) return signInLimited(url, retryAfter);

  const returnTo = adminPage(url.searchParams.get(RETURN_PARAM), url);

  return orFailed(url, returnTo, () => startLogin(url, identity, returnTo));
}

function finishSignIn({ request, url, identity, clientAddress }: Visit): Promise<Response> {
  if (!provider) throw new HttpError("This deployment does not sign in.", "invalid");

  return orFailed(url, undefined, async () => {
    const login = await verifyLogin(request, url, identity);

    // Refused without counting it, since another site can send a visitor here.
    if (!login) return signInFailed(url, "expired");

    const retryAfter = signInWait(clientAddress);

    if (retryAfter) return signInLimited(url, retryAfter);

    const response = await orFailed(url, login.returnTo, () => completeLogin(url, login));

    // Another tab may have started a newer sign-in. Only consume a matching cookie.
    response.headers.append("set-cookie", cookies.login.clear(url));

    return response;
  });
}

/** A step of the sign-in, whose failure the admin page it returns to explains. */
async function orFailed(
  url: URL,
  returnTo: string | undefined,
  step: () => Promise<Response>,
): Promise<Response> {
  try {
    return await step();
  } catch (err) {
    return signInFailed(url, err instanceof AccessDeniedError ? "access" : "failed", returnTo, err);
  }
}

function signInFailed(url: URL, reason: SignInError, returnTo?: string, cause?: unknown): Response {
  logSecurity("signInFailed", reason, cause);
  const page = new URL(returnTo ?? homePath, url);
  page.searchParams.set(ERROR_PARAM, reason);

  return signInRedirect(page.pathname + page.search);
}

async function signOut({ request, url, identity }: Visit): Promise<Response> {
  const raw = cookies.session.read(request);
  const sealed = provider && (await unseal(raw, provider, identity));

  if (provider && sealed?.kind === "sealed") await endSession(provider, sealed.session);

  // Cached media may outlive the session cookie.
  const response = Response.json({ ok: true }, { headers: { "clear-site-data": '"cache"' } });

  // Expire the cookie even if the server can no longer decrypt it to revoke the token.
  response.headers.append("set-cookie", cookies.session.clear(url));
  response.headers.append("set-cookie", cookies.signedOut.set(url, "1"));

  return response;
}

/** The assistant's calls travel apart from the editor's. Taken at its word, the review guarding editors rather than against them. */
const contextOf = ({ request, session }: EditorVisit): RequestContext =>
  createContext(session, request.headers.has(ASSISTANT_HEADER));

async function runBatch(visit: EditorVisit): Promise<Response> {
  const { data: calls } = batchSchema.safeParse(await readJson(visit.request, MAX_DATA_BYTES));

  if (!calls) throw new HttpError("A batch of operations is required.", "invalid");

  if (calls.length > MAX_BATCH_OPS) {
    throw new HttpError(`A batch may carry at most ${MAX_BATCH_OPS} operations.`, "invalid");
  }

  const ctx = contextOf(visit);
  // Reads run at once and share what they read. A batch carrying a write runs in order, each operation
  // in a context of its own, so none inherits what another left behind. Each fails on its own.
  const reads = calls.every(({ op }) => !isWriteOperation(op));
  const results = await (reads
    ? Promise.all(calls.map((call) => runOne(ctx, call)))
    : Array.fromAsync(calls, (call) => runOne(contextOf(visit), call)));

  return Response.json(results);
}

/** A decoded path segment that names more, or other, than one segment. */
const isUnsafeSegment = (segment: string): boolean =>
  segment === "." || segment === ".." || ["/", "\\", "\0"].some((char) => segment.includes(char));

/** What a site's page handler may answer with, caching, cookies and the CMS's own signals staying the CMS's. */
const PAGE_HEADERS = [
  "content-type",
  "content-security-policy",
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
  { request, session }: EditorVisit,
  { key = "", 0: path = "" }: Groups,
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

/** One media file of a library, at the still encoded `path` within it. */
async function serveMedia(
  visit: EditorVisit,
  { library: id = "", 0: path = "" }: Groups,
): Promise<Response> {
  const { request, url } = visit;
  const libraryId = parseMediaLibrary(clientConfig.media, id);

  if (!libraryId) throw new HttpError("Unknown media library.", "notFound");

  let filePath: string;

  try {
    filePath = decodeURIComponent(path);
  } catch {
    throw new HttpError("Invalid media path.", "invalid");
  }

  const version = url.searchParams.get("v") ?? undefined;

  const library = contextOf(visit).media(libraryId);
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
      "content-type": servedContentType(filePath),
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
async function upload(visit: EditorVisit): Promise<Response> {
  const { request, url } = visit;
  const { data: params } = uploadSchema.safeParse(Object.fromEntries(url.searchParams));

  if (!params)
    throw new HttpError("An upload needs a path, a library, its size and its SHA-256.", "invalid");

  const libraryId = parseMediaLibrary(clientConfig.media, params.library);

  if (!libraryId) throw new HttpError("Unknown media library.", "notFound");

  const library = contextOf(visit).media(libraryId);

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

async function startLogin(url: URL, identity: ProxyIdentity, returnTo?: string): Promise<Response> {
  // Without a provider there is nothing to ask, so signing in only ends having signed out.
  if (!provider) {
    return signInRedirect(
      returnTo ?? homePath,
      cookies.session.clear(url),
      cookies.signedOut.clear(url),
    );
  }

  const reauth = returnTo != null && new URL(returnTo, url).searchParams.has(SIGNED_IN_PARAM);

  return toProvider(provider, url, identity, { returnTo }, reauth);
}

interface VerifiedLogin {
  provider: ProviderConfig;
  key: SessionKey;
  code?: string;
  /** What the provider answered in place of a code. */
  error?: string;
  verifier: string;
  returnTo?: string;
}

async function verifyLogin(
  request: Request,
  url: URL,
  identity: ProxyIdentity,
): Promise<VerifiedLogin | undefined> {
  const cookie = cookies.login.read(request);

  if (!provider || !cookie) return;

  const states = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  const errors = url.searchParams.getAll("error");

  if (
    states.length !== 1 ||
    !stateSchema.safeParse(states[0]).success ||
    codes.length + errors.length !== 1 ||
    !(codes[0] || errors[0])
  ) {
    return;
  }

  const key = sessionKey(provider, identity);
  const login = await cookies.login.verify(key, cookie);

  if (!login || states[0] !== challengeFor(login.verifier)) return;

  return { ...login, provider, key, code: codes[0], error: errors[0] };
}

async function completeLogin(
  url: URL,
  { provider, key, code, error, verifier, returnTo }: VerifiedLogin,
): Promise<Response> {
  if (!code) {
    return error === "access_denied"
      ? signInFailed(url, "denied", returnTo)
      : signInFailed(url, "failed", returnTo, error);
  }

  const retryAfter = exchanges.count("all");

  if (retryAfter) return signInLimited(url, retryAfter);

  const session = await exchangeCode(provider, code, callbackUrl(url), verifier);
  const sessionCookie = await cookies.session.issue(url, key, session);

  return signInRedirect(returnTo ?? homePath, sessionCookie, cookies.signedOut.clear(url));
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
const batchSchema = z.array(z.object({ op: z.string(), input: z.unknown().optional() })).min(1);

type BatchCall = z.infer<typeof batchSchema>[number];

async function runOne(ctx: RequestContext, { op, input }: BatchCall): Promise<OperationResult> {
  try {
    return { ok: true, data: await dispatch(ctx, op, input ?? {}) };
  } catch (err) {
    return { ok: false, error: failureOf(err) };
  }
}
