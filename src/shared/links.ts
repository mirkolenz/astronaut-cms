/**
 * The one policy for URLs in content. A URL may only be written where the schema
 * declares one, a `link()` or `z.url()` field or a Markdown link, and has to be
 * one a visitor can safely follow. Every other string may not act as a link at
 * all, since a component can render any prop as an `href` and nothing in its
 * schema would say so.
 *
 * Both checks resolve a value the way a browser resolves an `href`, which drops
 * tabs and newlines, trims control characters and ignores case, so no spelling
 * of a scheme gets past a plain string comparison.
 */
import { z } from "astro/zod";

const LINK_PROTOCOLS = ["http:", "https:", "mailto:", "tel:"];

// Every scheme a browser acts on by itself: the ones a link may use, the ones
// that run or embed content, and the rest it navigates to or fetches. Any other
// scheme ("isbn:", "re:") is at most handed to an external app, with a prompt.
const NAVIGABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  ...LINK_PROTOCOLS,
  "javascript:",
  "vbscript:",
  "data:",
  "blob:",
  "file:",
  "ftp:",
  "ws:",
  "wss:",
]);

const BASE = new URL("https://relative.invalid/");

const LINK_KINDS = "relative, http, https, mailto or tel URL";

export const LINK_MESSAGE = `Expected a ${LINK_KINDS}.`;

export const LINK_DESCRIPTION = `A ${LINK_KINDS}.`;

export const PLAIN_TEXT_MESSAGE =
  "Plain text may not be a link. Declare the field with link() to hold a URL.";

const resolve = (value: string): URL | null => URL.parse(value, BASE);
const linkText = (value: string) => value.replace(/[\t\n\r]/g, "").trimStart();
const networkPath = (text: string) => /^[\\/]{2}/.test(text);

/** Whether a value declared as a link points somewhere a visitor may follow. */
export function isAllowedLink(value: string): boolean {
  const url = resolve(value);

  if (!url || !LINK_PROTOCOLS.includes(url.protocol)) return false;

  // A relative path inherits the host. A different host needs an explicit scheme.
  return URL.canParse(value) || (url.origin === BASE.origin && !networkPath(linkText(value)));
}

/** Why a URL may not be written as a link, or nothing if it may. */
export const linkError = (url: string): string | undefined =>
  isAllowedLink(url) ? undefined : `Invalid link "${url}". ${LINK_MESSAGE}`;

/** A bare name is a relative path, even when it looks like a hostname. */
export function normalizeLink(text: string): string | undefined {
  const link = text.trim();

  if (!link || (/\s/.test(link) && !/^[/#?.]/.test(link) && !URL.canParse(link))) return undefined;
  if (z.regexes.email.test(link)) return `mailto:${link}`;

  return isAllowedLink(link) ? link : undefined;
}

/** Limits a string schema to the links a visitor may follow. */
export function allowedLinks<T extends z.ZodType<string>>(schema: T): T {
  return schema.refine(isAllowedLink, LINK_MESSAGE);
}

// The schemes a browser runs as script, with a space after the colon too.
const SCRIPT_PROTOCOLS: ReadonlySet<string> = new Set(["javascript:", "vbscript:"]);

/**
 * Whether plain text would act as a link if rendered as an `href`: it resolves
 * off the page, to a scheme a browser acts on or to another host. Prose that
 * merely contains a colon ("ISBN:978", "Update: new pricing") does not, and
 * neither does a scheme followed by a space ("Data: what we collect"), unless
 * it is one a browser runs as script.
 */
export function isLinkLike(value: string): boolean {
  const text = linkText(value);

  // Without a colon or a pair of slashes there is neither a scheme nor a host,
  // which settles nearly all prose without parsing it.
  if (!/:|[\\/]{2}/.test(text)) return false;

  const url = resolve(value);

  if (!url || !NAVIGABLE_PROTOCOLS.has(url.protocol)) return false;
  if (networkPath(text)) return true;
  if (url.origin === BASE.origin && !URL.canParse(value)) return false;

  const scheme = url.protocol.length;
  const next = text.charAt(scheme);
  const spaced = next !== "" && next.trim() === "";

  return (
    !spaced ||
    SCRIPT_PROTOCOLS.has(url.protocol) ||
    text.slice(0, scheme).toLowerCase() !== url.protocol
  );
}

/** Whether text is an address as a whole, which links the text it is pasted on. */
export const isAddress = (text: string): boolean =>
  !/\s/.test(text) && isLinkLike(text) && isAllowedLink(text);

/** Whether any string inside a value of unknown shape acts as a link. */
export function containsLink(value: unknown): boolean {
  if (typeof value === "string") return isLinkLike(value);
  if (Array.isArray(value)) return value.some(containsLink);
  if (value && typeof value === "object") return Object.values(value).some(containsLink);

  return false;
}
