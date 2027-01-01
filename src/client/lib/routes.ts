/**
 * Addressing and reaching the CMS API. Kept apart from `api.ts` as the session probe needs
 * both before the config it delivers exists.
 */
import { ANSWER_HEADER, API_LOGIN, DEV_ADMIN_HOST, RETURN_PARAM, SIGNED_OUT } from "@/shared/auth";
import { lapsedError, waitForSignIn, withSessionSignal } from "@/client/lib/reauth";

/** Absolute URL for a path of the CMS. */
export const apiUrl = (path: string): string => new URL(path, window.location.origin).href;

/** Absolute URL for a path of the site, which `astro dev` serves beside the admin. A build knows its full address. */
export const siteUrl = (path: string): string =>
  new URL(path, window.location.origin.replace(DEV_ADMIN_HOST, "localhost")).href;

/** Sign in through this admin's own API and return to the requested page. */
export function signInUrl(page: URL): string {
  const url = new URL(apiUrl(API_LOGIN));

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
 * `fetch` for the CMS's own routes, which survives a lapsed session: the request waits while the
 * editor signs in again (see `reauth.ts`) and is then sent once more. A stream body cannot be
 * sent twice and fails instead, as does anything before the admin mounts.
 *
 * It is first sent again after the requests sent before it, as one of them may have renewed the session.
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
