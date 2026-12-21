/**
 * What every CMS-owned response and every CMS-owned request body has in common,
 * so no injected route has to restate it.
 */

/**
 * Hardening headers carried by every response the CMS serves. `nosniff` keeps a
 * body from being interpreted as something other than the type it declares, and
 * `no-referrer` keeps repository, entry and media paths out of the `Referer` of
 * everything the admin reaches. The cross-origin policies keep other sites from
 * embedding what the CMS serves or holding a handle on the admin's window, which
 * the admin needs neither of, since it opens nothing it talks back to.
 *
 * Deliberately no `Permissions-Policy`: WebMCP is gated by the `tools` feature,
 * which is allowed for a document's own origin only while nothing says
 * otherwise. Adding a policy here has to name `tools=(self)`, or the admin's
 * tool registration starts failing with `NotAllowedError`.
 */
export const HARDENING_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  // Search engines index none of it, the admin, its API or the media it serves.
  "x-robots-tag": "noindex, nofollow",
};

/**
 * Marks a request that is about to change content, for the dev server's reload
 * suppression. Set by the admin rather than inferred from the method, because
 * every operation is a POST and only the caller knows which one it is sending.
 */
export const WRITE_HEADER = "x-astronaut-cms-write";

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
 * The body as it arrives, refusing anything over `maxBytes`. A route that
 * forwards a body to a paid upstream, spends a secret on it, or holds it in a
 * serverless instance's memory cannot let the caller choose its size, and
 * `content-length` is only a claim, so the stream is measured as it is read and
 * abandoned the moment it goes over.
 *
 * Yields the chunks rather than a body, so the two readers below each build the
 * shape they want without either paying for the other's.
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

/**
 * The body as a stream of exactly `size` bytes, for an upload relayed as it
 * arrives rather than held. A body that ends short errors the stream, so what
 * it feeds never commits a truncated file.
 */
export function readStream(request: Request, size: number): ReadableStream<Uint8Array> {
  const source = chunks(request, size);
  let received = 0;

  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await source.next();

      if (done) {
        if (received < size) throw new IncompleteBodyError(size, received);

        controller.close();

        return;
      }

      received += value.length;
      controller.enqueue(value);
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

/**
 * A request body of a known length, which storage behind a presigned URL
 * commonly insists on rather than a chunked one. Node takes the length from the
 * `content-length` header, Workers ignore that header and take it from their own
 * fixed-length stream.
 */
export function withLength(
  stream: ReadableStream<Uint8Array>,
  length: number,
): { body: ReadableStream<Uint8Array>; headers: { "content-length": string } } {
  return {
    body: globalThis.FixedLengthStream
      ? stream.pipeThrough(new globalThis.FixedLengthStream(length))
      : stream,
    headers: { "content-length": String(length) },
  };
}

/** HTTP Basic credentials, as an `authorization` header value. */
export const basicAuthorization = (user: string, password: string): string =>
  `Basic ${btoa(`${user}:${password}`)}`;

/**
 * The body as text, for the routes whose bodies are JSON. Decoded as it arrives,
 * so a multi-byte character split across two chunks survives and the bytes are
 * never held twice.
 */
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
export const strongTag = (etag: string): string => (etag.startsWith("W/") ? etag.slice(2) : etag);

/**
 * Whether an `If-None-Match` list names `etag`. Weak comparison, which is what
 * RFC 9110 prescribes for this header, so a `W/` prefix a proxy added still matches.
 */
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

/**
 * A single `bytes=` range, which is all a media element asks for. Anything else
 * reads as no range at all, and is answered with the whole file, exactly as a
 * server that ignores the header would.
 */
export function parseByteRange(header: string | null): ByteRange | null {
  const { start, end } = header?.match(/^bytes=(?<start>\d*)-(?<end>\d*)$/)?.groups ?? {};

  if (!start && !end) return null;

  return { start: start ? Number(start) : undefined, end: end ? Number(end) : undefined };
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
