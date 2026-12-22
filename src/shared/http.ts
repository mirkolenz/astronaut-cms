/** What every CMS-owned response and request body has in common, so no injected route restates it. */

/**
 * Hardening headers of every response the CMS serves: `nosniff`, `no-referrer` to keep paths out of the
 * `Referer`, and cross-origin policies against embedding.
 * Deliberately no `Permissions-Policy`, since WebMCP needs `tools=(self)`, which a policy here would have to name.
 */
export const HARDENING_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  // Search engines index none of it, the admin, its API or the media it serves.
  "x-robots-tag": "noindex, nofollow",
};

/** Stored bytes under a type the server settles, opened as a page with an opaque origin and no scripts. */
export const sandboxedHeaders = (contentType: string): Record<string, string> => ({
  "content-type": contentType,
  "content-security-policy": "sandbox",
});

/** Marks a request that changes content, for the dev server's reload suppression, since every operation is a POST. */
export const WRITE_HEADER = "x-astronaut-cms-write";

/** Marks a request as the assistant's calls rather than the editor's, which a Git backend records in its commits. */
export const ASSISTANT_HEADER = "x-astronaut-cms-assistant";

/** Thrown by {@link readBody} when a request body exceeds a route's limit. */
export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body is larger than the ${maxBytes} byte limit for this endpoint.`);
    this.name = "BodyTooLargeError";
  }
}

/** Thrown by {@link readStream} when a body ends short of the size it declared. */
export class IncompleteBodyError extends Error {
  constructor(size: number, received: number) {
    super(`Request body ended after ${received} of its ${size} bytes.`);
    this.name = "IncompleteBodyError";
  }
}

/**
 * The body chunks as they arrive, refusing anything over `maxBytes`. `content-length` is only a claim,
 * so the stream is measured as it is read and abandoned the moment it goes over.
 */
async function* chunks(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length"));

  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(maxBytes);

  let size = 0;

  // Leaving the loop, by a throw or a caller that stops, cancels the stream.
  for await (const value of request.body ?? []) {
    size += value.length;

    if (size > maxBytes) throw new BodyTooLargeError(maxBytes);

    yield value;
  }
}

/** The body as a stream of exactly `size` bytes, which errors when it ends short so no truncated file is committed. */
export function readStream(
  request: Request,
  size: number,
  onError?: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const source = chunks(request, size);
  let received = 0;

  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await source.next();

        if (done) {
          if (received < size) throw new IncompleteBodyError(size, received);

          controller.close();

          return;
        }

        received += value.length;
        controller.enqueue(value);
      } catch (error) {
        onError?.(error);

        throw error;
      }
    },
    async cancel() {
      await source.return(undefined);
    },
  });
}

type FixedLengthStreamConstructor = new (length: number) => TransformStream<Uint8Array, Uint8Array>;

declare global {
  /** Workers only: the one stream a request is sent with a `content-length` for. */
  var FixedLengthStream: FixedLengthStreamConstructor | undefined;
}

/** A request body of a known length, which presigned storage insists on, as a fixed-length stream on Workers and a header on Node. */
export function withLength(
  stream: ReadableStream<Uint8Array>,
  length: number,
): {
  body: ReadableStream<Uint8Array>;
  headers: { "content-length": string };
  /** What Node requires of a streamed body, which `RequestInit` does not list yet. */
  duplex: "half";
} {
  return {
    body: globalThis.FixedLengthStream
      ? stream.pipeThrough(new globalThis.FixedLengthStream(length))
      : stream,
    headers: { "content-length": String(length) },
    duplex: "half",
  };
}

/** HTTP Basic credentials, as an `authorization` header value. */
export const basicAuthorization = (user: string, password: string): string =>
  `Basic ${new TextEncoder().encode(`${user}:${password}`).toBase64()}`;

/** The body as text, decoded as it arrives so a multi-byte character split across chunks survives. */
export async function readBody(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";

  for await (const chunk of chunks(request, maxBytes)) {
    text += decoder.decode(chunk, { stream: true });
  }

  return text + decoder.decode();
}

/** The value of the cookie `name` in a `Cookie` header, or in `document.cookie`, which spells them alike. */
export function readCookie(cookies: string | null, name: string): string | undefined {
  for (const pair of cookies?.split(";") ?? []) {
    const separator = pair.indexOf("=");

    if (separator !== -1 && pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }

  return undefined;
}

/** An entity tag without the `W/` that marks a weak one. */
const strongTag = (etag: string): string => (etag.startsWith("W/") ? etag.slice(2) : etag);

/** Whether an `If-None-Match` list names `etag`, by weak comparison as RFC 9110 prescribes. */
export function matchesEtag(header: string | null, etag: string): boolean {
  return (
    header?.split(",").some((entry) => {
      const tag = entry.trim();

      return tag === "*" || strongTag(tag) === etag;
    }) ?? false
  );
}

/** One `bytes=` range as a request spells it, a suffix when `start` is absent. */
export interface ByteRange {
  start?: number;
  end?: number;
}

/** How a range of a file is answered: 206 with its bytes, or 416 when none lie inside. */
export interface PartialContent {
  status: 206 | 416;
  /** Absent only for a 416 relayed from a source that did not name the size. */
  contentRange?: string;
  /** Inclusive offsets of the bytes to send, absent for a 416. */
  span?: { start: number; end: number };
}

/** A single `bytes=` range, which is all a media element asks for. Anything else reads as no range. */
export function parseByteRange(header: string | null): ByteRange | null {
  const { start, end } = header?.match(/^bytes=(?<start>\d*)-(?<end>\d*)$/)?.groups ?? {};

  if (!start && !end) return null;

  const range = { start: start ? Number(start) : undefined, end: end ? Number(end) : undefined };

  // An inverted range is invalid, which RFC 9110 says to ignore.
  if (range.start !== undefined && range.end !== undefined && range.end < range.start) return null;

  return range;
}

/** The header a range is forwarded upstream with. Inverse of {@link parseByteRange}. */
export const rangeHeader = ({ start, end }: ByteRange): string =>
  `bytes=${start ?? ""}-${end ?? ""}`;

/** Settles a range against the size of the file it addresses. */
export function partialContent({ start, end }: ByteRange, size: number): PartialContent {
  const [first, last] =
    start === undefined
      ? [Math.max(size - (end ?? 0), 0), size - 1]
      : [start, Math.min(end ?? size - 1, size - 1)];

  if (first > last || first >= size) return { status: 416, contentRange: `bytes */${size}` };

  return {
    status: 206,
    contentRange: `bytes ${first}-${last}/${size}`,
    span: { start: first, end: last },
  };
}

/** Whether a `Link` header (RFC 8288) has a link whose `rel` includes `relation`. */
export function hasLinkRelation(header: string | null, relation: string): boolean {
  for (const [, params = ""] of header?.matchAll(/<[^>]*>([^<]*)/g) ?? []) {
    for (const param of params.split(";")) {
      const [name = "", value = ""] = param.split("=", 2).map((part) => part.trim());

      if (name.toLowerCase() !== "rel") continue;

      if (value.replace(/^"|"$/g, "").toLowerCase().split(/\s+/).includes(relation)) return true;
    }
  }

  return false;
}
