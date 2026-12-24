/**
 * URL primitives shared by the server relays, the admin bundle and the build.
 * Small enough to be tempting to re-write per call site, which is exactly why
 * they live in one place: a join that disagrees about slashes produces a URL
 * that resolves to the wrong thing rather than failing outright.
 */
import type { CmsServerConfig } from "@/integration/types";

export const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");

/** Hostnames as `URL` spells them, IPv6 in brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether a request was addressed to this machine by a name no DNS answer can redirect, subdomains of `localhost` included (RFC 6761). */
export const isLoopback = ({ hostname }: URL): boolean =>
  LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");

/** Where a camel-case word ends, or a separator is. */
const WORD_BOUNDARY = /[-_./]|(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;

/** A collection's name in the admin's URLs, lowercase with hyphens as URLs have it, so `tastingPage` is `tasting-page`. */
export const collectionSlug = (name: string): string =>
  name.split(WORD_BOUNDARY).join("-").toLowerCase();

export function slugify(value: string): string {
  return (
    value
      .normalize("NFKD")
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.join("-") ?? ""
  );
}

/** Drops one trailing slash, keeping a lone "/" as the root. */
export const withoutTrailingSlash = (path: string): string => path.replace(/\/$/, "") || "/";

const withTrailingSlash = (path: string): string => (path.endsWith("/") ? path : `${path}/`);

/** Whether a URL path is `base` itself or lies below it, `/` being every path. */
export function isWithinPath(path: string, base: string): boolean {
  const root = withoutTrailingSlash(base);

  return path === root || path.startsWith(withTrailingSlash(root));
}

/** Joins URL segments with exactly one slash between each, keeping the last one's trailing slash. */
export const joinUrl = (base: string, ...segments: string[]): string =>
  segments.reduce(
    (url, segment) =>
      !segment ? url : url ? withTrailingSlash(url) + segment.replace(/^\/+/, "") : segment,
    base,
  );

/** Whether a value carries its own scheme rather than resolving against a base. */
export const isAbsoluteUrl = (value: string): boolean => URL.canParse(value);

/**
 * Rewrites a URL path into the form the host site's `trailingSlash` policy makes
 * Astro match. A mismatch either 404s (an injected API route) or fails to match
 * the callback URL registered with the OAuth provider. "ignore" matches both.
 */
export function conformTrailingSlash(
  rawUrl: string,
  policy: "always" | "never" | "ignore",
): string {
  if (policy === "ignore") return rawUrl;

  const url = new URL(rawUrl);

  url.pathname = conformPath(url.pathname, policy);

  return url.href;
}

/** {@link conformTrailingSlash} for a path alone. */
export function conformPath(path: string, policy: "always" | "never" | "ignore"): string {
  if (policy === "ignore") return path;

  return policy === "always" ? withTrailingSlash(path) : withoutTrailingSlash(path);
}

/** The same mounted path for OAuth registration at build time and redirects at runtime. */
export function cmsPath(
  { root, trailingSlash }: Pick<CmsServerConfig, "root" | "trailingSlash">,
  path = "",
): string {
  return conformPath(joinUrl(root, path), trailingSlash);
}
