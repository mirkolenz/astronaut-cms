/**
 * Addressing and reaching the CMS API.
 *
 * Both halves are here rather than in `api.ts` because the session probe needs
 * them before there is any config to read, and `api.ts` reads the config. The
 * routing facts are rendered onto the shell by `admin.astro` for the same
 * reason: the config is delivered by the probe, and the probe has to be
 * addressed first.
 */
import { ADMIN_ROOT_ID, ANSWER_HEADER, RETURN_PARAM, SIGNED_OUT } from "@/shared/auth";
import { lapsedError, waitForSignIn, withSessionSignal } from "@/client/lib/reauth";
import { conformTrailingSlash, joinUrl } from "@/shared/url";

interface RootData {
  /** Path everything the CMS serves lives under, the site `base` joined with the `mountPoint`. */
  root: string;
  /** The host's `trailingSlash` policy, which every URL under `root` has to follow. */
  trailingSlash: "always" | "never" | "ignore";
}

let rootData: RootData | undefined;

/** What the shell renders onto its root, fixed for the page's lifetime, so read once and on first use. */
export function adminRoot(): RootData {
  if (!rootData) {
    const { root = "/", trailingSlash } = document.getElementById(ADMIN_ROOT_ID)?.dataset ?? {};
    rootData = {
      root,
      trailingSlash:
        trailingSlash === "always" || trailingSlash === "never" ? trailingSlash : "ignore",
    };
  }

  return rootData;
}

/** Absolute URL for a CMS file route, whose extension exempts it from `trailingSlash`. */
export const fileUrl = (path: string): string =>
  new URL(joinUrl(adminRoot().root, path), window.location.origin).href;

/** Absolute URL for a CMS API path, in the form the host's `trailingSlash` makes Astro match. */
export const apiUrl = (path: string): string =>
  conformTrailingSlash(fileUrl(path), adminRoot().trailingSlash);

/** The CMS's sign-in at `login`, a path or a URL, sending the editor back to `page` once done. */
export function returningTo(login: string, page: URL): string {
  const url = new URL(login, page);

  url.searchParams.set(RETURN_PARAM, page.pathname + page.search);

  return url.href;
}

/**
 * Whether a session lapsed: the CMS refused the request for want of one, which
 * the header every CMS answer carries says, or an access proxy in front of the
 * site refused it before it got there. A proxy answers with a redirect to its
 * own login, which a `fetch` can only surface as an opaque CORS failure and
 * which the CMS's own routes never send, or with a login page inline. Any other
 * answer the CMS did not send, a host's 413 or a gateway's 502, is the caller's.
 */
function sessionLapsed(response: Response): boolean {
  const answer = response.headers.get(ANSWER_HEADER);

  if (response.type === "opaqueredirect" || answer === SIGNED_OUT) return true;

  return answer == null && (response.status === 401 || response.status === 403);
}

/** The CMS requests still on their way, any of which may be bringing a renewed session cookie. */
const inFlight = new Set<Promise<Response>>();

function send(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const request = fetch(input, {
    ...init,
    signal: withSessionSignal(signal),
    credentials: "same-origin",
    redirect: "manual",
  });
  const forget = () => inFlight.delete(request);

  inFlight.add(request);
  void request.then(forget, forget);

  return request;
}

/**
 * `fetch` for the CMS's own routes, which survives a lapsed session: the
 * request waits while the editor signs in again (see `reauth.ts`) and is then
 * sent once more, so nothing unsaved is lost to a reload. A body that cannot be
 * sent twice, a stream, fails instead, as does anything before the admin mounts.
 *
 * Sent once more before anyone is asked, after the requests sent before it:
 * one of them may have renewed the session, on a serverless host in another
 * instance, and its new cookie is what this one lacked.
 */
export const apiFetch: typeof fetch = async (input, init) => {
  const earlier = [...inFlight];
  const response = await send(input, init);

  if (!sessionLapsed(response)) return response;

  if (input instanceof Request || init?.body instanceof ReadableStream) throw lapsedError();

  await Promise.allSettled(earlier);

  const again = await send(input, init);

  if (!sessionLapsed(again)) return again;

  await waitForSignIn(init?.signal);

  const retried = await send(input, init);

  if (sessionLapsed(retried)) throw lapsedError();

  return retried;
};
