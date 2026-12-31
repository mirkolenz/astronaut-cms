/**
 * How a request reaches a handler. A route is only made with a guard, and its handler only gets what the
 * guard established, so none answers ahead of its checks. What no route claims is refused as an editor's would be.
 */
import { ProxyIdentity } from "@/server/access-proxy";
import { authenticate, sessionOf, type Authenticated } from "@/server/authentication";
import { HttpError } from "@/server/errors";
import { toResponse } from "@/server/failures";
import { isSameOrigin, type Session } from "@/server/session";
import type { DevBranch } from "@/server/storage/dev-branch";

/** A request at the admin's own address, about which nothing else is known. */
export interface Arrival {
  request: Request;
  url: URL;
  /** The caller's as the adapter determined it. */
  clientAddress?: string;
  /** Set by `astro dev`. */
  local?: DevBranch;
}

/** A request the access proxy let through, where there is one. */
export interface Visit extends Arrival {
  identity: ProxyIdentity;
}

/** A visit by an editor who may still edit the site. */
export interface EditorVisit extends Visit {
  session: Session;
}

/** Runs `next` with what it established about a request, or refuses it. */
type Guard<Context> = (
  arrival: Arrival,
  next: (context: Context) => Promise<Response>,
) => Promise<Response>;

/** What a pattern of a route matched, by name or position. */
export type Groups = Partial<Record<string, string>>;

export interface Route {
  method: "GET" | "POST" | "PUT" | "any";
  /** Below the CMS root, a string being the whole path. */
  path: string | URLPattern;
  answer(arrival: Arrival, groups: Groups): Promise<Response>;
}

/** The one way to make a route, which stays in this module, so every guard there is stands here. */
const guardedBy =
  <Context>(guard: Guard<Context>) =>
  (
    method: Route["method"],
    path: Route["path"],
    handler: (context: Context, groups: Groups) => Response | Promise<Response>,
  ): Route => ({
    method,
    path,
    answer: (arrival, groups) => guard(arrival, async (context) => handler(context, groups)),
  });

const visit = async (arrival: Arrival): Promise<Visit> => ({
  ...arrival,
  identity: await ProxyIdentity.verify(arrival.request),
});

type Check = (arrival: Arrival) => void;

const requireSameOrigin: Check = ({ request, url }) => {
  if (!isSameOrigin(request, url)) {
    throw new HttpError("Cross-origin request blocked.", "forbidden");
  }
};

/** The browser has to open a page, rather than prefetch or embed one the visitor never asked for. */
const requireNavigation: Check = ({ request: { headers } }) => {
  if (
    (headers.get("sec-fetch-dest") ?? "document") !== "document" ||
    headers.get("sec-purpose")?.includes("prefetch")
  ) {
    throw new HttpError("Sign-in requires a page navigation.", "forbidden");
  }
};

/** For a request the access proxy let through and none of the `checks` refuses. */
const visiting = (...checks: Check[]) =>
  guardedBy<Visit>(async (arrival, next) => {
    const context = await visit(arrival);

    for (const check of checks) check(arrival);

    return next(context);
  });

/** For a page another site may open, as the Git provider does. */
export const fromAnySite = visiting(requireNavigation);

/** For a page only the admin opens, or the visitor by its address. */
export const fromAdminPage = visiting(requireSameOrigin, requireNavigation);

/** For the admin's own requests, signed in or not. */
export const fromAdmin = visiting(requireSameOrigin);

/** Who is asking, once the provider could be asked about them. */
export type Settled = Exclude<Authenticated, { kind: "unconfirmed" }>;

/** Who the cookie says is asking, whose renewal even a failed answer carries, since a token can lapse mid-request. */
async function identified(
  arrival: Arrival,
  next: (context: Visit & { authenticated: Settled }) => Promise<Response>,
): Promise<Response> {
  const context = await visit(arrival);

  requireSameOrigin(arrival);

  const { request, url, local } = arrival;
  const authenticated = await authenticate(request, url, context.identity, local);
  const answer = async () => {
    if (authenticated.kind === "unconfirmed") throw authenticated.failure;

    return next({ ...context, authenticated });
  };
  const response = await answer().catch(toResponse);

  if ("cookie" in authenticated && authenticated.cookie) {
    response.headers.append("set-cookie", authenticated.cookie);
    // Even media, which the browser may keep otherwise.
    response.headers.set("cache-control", "private, no-store");
  }

  return response;
}

/** For how the shell asks whether it is signed in, which anyone may. */
export const fromAnyone = guardedBy(identified);

/** For everything else: an editor who may still edit the site. */
export const fromEditor = guardedBy<EditorVisit>((arrival, next) =>
  identified(arrival, async ({ authenticated, ...context }) =>
    next({ ...context, session: editorOf(authenticated) }),
  ),
);

function editorOf(authenticated: Settled): Session {
  if ("session" in authenticated) return sessionOf(authenticated);

  // A misconfigured deployment reads as unsigned here and says why only to the shell's probe.
  throw new HttpError("Not signed in.", "signedOut");
}

const unknown = fromEditor("any", "", () => {
  throw new HttpError("Not found.", "notFound");
});

/** Answers by the first of `routes` that claims the request. */
export function answerBy(
  routes: readonly Route[],
  path: string,
  arrival: Arrival,
): Promise<Response> {
  const { method } = arrival.request;

  for (const route of routes) {
    if (route.method !== "any" && route.method !== method) continue;

    const groups =
      typeof route.path === "string"
        ? route.path === path && {}
        : route.path.exec({ pathname: path })?.pathname.groups;

    if (groups) return route.answer(arrival, groups);
  }

  return unknown.answer(arrival, {});
}
