/** A REST client for one Git provider over `fetch` alone, since the SDKs are too heavy for Workers. */
import { z } from "astro/zod";
import { hasLinkRelation, withLength } from "@/shared/http";
import { ApiError, apiError, rateLimitWait, retrySeconds } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import { joinUrl } from "@/shared/url";

/** The longest rate limit wait a request sits out rather than failing. */
const MAX_RETRY_WAIT = 10_000;

/** The `errors` of a GraphQL answer, which arrives with a 200. */
export const graphqlErrors = z
  .array(z.object({ message: z.string(), type: z.string().optional() }))
  .optional();

/**
 * The failure of a GraphQL query of `provider`, by its errors or for answering without its data.
 * A rate limit or a timeout reads as it would over REST, neither of which every provider gives a type.
 */
export function graphqlError(
  provider: string,
  errors: z.output<typeof graphqlErrors>,
  headers: Headers,
): Error {
  const message = `${provider}: ${errors?.map((error) => error.message).join(", ") || "unreadable"}`;

  if (errors?.some((error) => error.type === "RATE_LIMITED" || /rate limit/i.test(error.message))) {
    return new ApiError(429, message, retrySeconds(rateLimitWait({ status: 429, headers })));
  }

  if (errors?.some((error) => /time[d ]?out/i.test(error.message))) {
    return new ApiError(502, message);
  }

  return new Error(message);
}

/** A file a JSON body carries as a base64 string, encoded as it streams, so it is sent once. */
export class Base64Content {
  /** Opens the file's bytes, only once the body is sent. */
  readonly open: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
  /** Their exact count, which the length of the body follows from. */
  readonly size: number;

  constructor(open: Base64Content["open"], size: number) {
    this.open = open;
    this.size = size;
  }
}

/** Encodes a stream as base64 between `head` and `tail`, the rest of each group of three bytes waiting for the next chunk. */
export function base64Stream(head = "", tail = ""): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  let rest = new Uint8Array(0);

  return new TransformStream({
    start: (controller) => controller.enqueue(encoder.encode(head)),
    transform(chunk, controller) {
      let bytes = chunk;

      // Copied only to join what the last chunk left over.
      if (rest.length > 0) {
        bytes = new Uint8Array(rest.length + chunk.length);
        bytes.set(rest);
        bytes.set(chunk, rest.length);
      }

      const whole = bytes.length - (bytes.length % 3);
      // Copied, since `slice` of a Node buffer is a view that would hold the whole chunk.
      rest = new Uint8Array(bytes.subarray(whole));

      if (whole > 0) controller.enqueue(encoder.encode(bytes.subarray(0, whole).toBase64()));
    },
    flush: (controller) => controller.enqueue(encoder.encode(rest.toBase64() + tail)),
  });
}

type Payload = { body: string } | ReturnType<typeof withLength>;

/** The request body of `value`. One holding a file is streamed as the file arrives, at a length known up front. */
async function jsonPayload(value: unknown): Promise<Payload> {
  const files: Base64Content[] = [];
  const placeholder = crypto.randomUUID();
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (!(item instanceof Base64Content)) return item;

    files.push(item);

    return placeholder;
  });
  const [file, ...others] = files;

  if (!file) return { body: json };

  if (others.length > 0) throw new Error("A request body carries one file at most.");

  const [head = "", tail = ""] = json.split(placeholder);
  const length = new TextEncoder().encode(head + tail).length + 4 * Math.ceil(file.size / 3);

  return withLength((await file.open()).pipeThrough(base64Stream(head, tail)), length);
}

interface ApiRequest {
  /** Appended to the base URL, with its segments already encoded. */
  path: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  body?: unknown;
  /** Overrides the client's default accept header. */
  accept?: string;
  headers?: Record<string, string>;
  /** Failure statuses answered as a response rather than thrown. */
  allow?: number[];
  /** Carries a file's bytes, so the upstream gets the upload timeout. */
  upload?: boolean;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(baseUrl: string, headers: Record<string, string>) {
    this.baseUrl = baseUrl;
    this.headers = headers;
  }

  async send({
    path,
    method = "GET",
    query,
    body,
    accept,
    headers,
    allow,
    upload = false,
  }: ApiRequest): Promise<Response> {
    const url = new URL(joinUrl(this.baseUrl, path));

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;

      for (const item of typeof value === "object" ? value : [value]) {
        url.searchParams.append(key, String(item));
      }
    }

    const sent = body === undefined ? undefined : await jsonPayload(body);
    const attempt = () => {
      const init = {
        ...sent,
        method,
        headers: {
          ...this.headers,
          ...headers,
          ...(accept && { accept }),
          ...(sent && { "content-type": "application/json" }),
          ...(sent && "headers" in sent && sent.headers),
        },
      };

      return upstreamFetch(url, init, { slow: upload });
    };
    let response = await attempt();
    const wait = rateLimitWait(response);

    // A rate limit refuses a request before it takes effect, so a short one is sat out once, a write included.
    // A streamed file is spent though, so whoever holds it sends it again.
    const spent = sent && typeof sent.body !== "string";

    if (!spent && wait !== undefined && wait <= MAX_RETRY_WAIT) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, wait));
      response = await attempt();
    }

    if (!response.ok && !allow?.includes(response.status)) {
      throw await apiError(response);
    }

    return response;
  }

  async json<T>(request: ApiRequest): Promise<T> {
    return (await this.send(request)).json();
  }

  /** Follow pagination without sending credentials to an upstream-provided URL. */
  async pages<T, Item>(request: ApiRequest, items: (result: T) => Item[]): Promise<Item[]> {
    const all: Item[] = [];

    for (let page = 1; ; page++) {
      const response = await this.send({
        ...request,
        query: { ...request.query, per_page: 100, ...(page > 1 && { page }) },
      });
      all.push(...items((await response.json()) as T));

      // GitHub links the next page, GitLab numbers it.
      if (
        !hasLinkRelation(response.headers.get("link"), "next") &&
        !response.headers.get("x-next-page")
      ) {
        return all;
      }
    }
  }

  /** A call made for its effect, whose body is released unread. */
  async run(request: ApiRequest): Promise<void> {
    await (await this.send(request)).body?.cancel();
  }
}
