/**
 * Addressing and reaching the CMS API.
 *
 * Both halves are here rather than in `api.ts` because the session probe needs
 * them before there is any config to read, and `api.ts` reads the config. The
 * routing facts are rendered onto the shell by `admin.astro` for the same
 * reason: the config is delivered by the probe, and the probe has to be
 * addressed first.
 */
import { ADMIN_ROOT_ID } from "@/shared/auth";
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
      trailingSlash: trailingSlash === "always" || trailingSlash === "never" ? trailingSlash : "ignore",
    };
  }

  return rootData;
}

/** Absolute URL for a CMS file route, whose extension exempts it from `trailingSlash`. */
export const fileUrl = (path: string): string =>
  new URL(joinUrl(adminRoot().root, path), window.location.origin).href;

/** Absolute URL for a CMS API path, in the form the host's `trailingSlash` makes Astro match. */
export const apiUrl = (path: string): string => conformTrailingSlash(fileUrl(path), adminRoot().trailingSlash);

const ACCESS_PROXY_MESSAGE =
  "The request never reached the CMS. If an access proxy protects this site " +
  "(Cloudflare Access, Vercel Deployment Protection, Netlify SSO), its session " +
  "has expired. Reload the page to sign in again.";

// A proxy that answers inline rather than redirecting sends its login page as
// HTML; the CMS routes only ever answer JSON or an event stream.
function isLoginInterstitial(response: Response): boolean {
  return (
    (response.status === 401 || response.status === 403) &&
    (response.headers.get("content-type") ?? "").includes("text/html")
  );
}

/**
 * `fetch` for the CMS's own routes, hardened against an access proxy in front of
 * the site. Those proxies answer an unauthenticated request with a redirect to
 * their own origin, which a browser `fetch` can only surface as an opaque CORS
 * failure, and a lapsed proxy session would otherwise reach the user as a bare
 * "network error" on a site that is plainly still up. The CMS's own routes never
 * redirect except on the sign-in path, which is a navigation rather than a fetch,
 * so `redirect: "manual"` is a safe signal.
 */
export const apiFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, {
    ...init,
    credentials: "same-origin",
    redirect: "manual",
  });

  if (response.type === "opaqueredirect" || isLoginInterstitial(response)) {
    throw new Error(ACCESS_PROXY_MESSAGE);
  }

  return response;
};
