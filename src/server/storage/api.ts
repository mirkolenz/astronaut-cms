/** A REST client for one Git provider over `fetch` alone, since the SDKs are too heavy for Workers. */
import { z } from "astro/zod";
import { hasLinkRelation, withLength } from "@/shared/http";
import { ApiError, apiError, passingError, retryWait } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import { joinUrl } from "@/shared/url";
import { BoundedCache } from "@/shared/coalesce";
import { sleep } from "@/shared/parallel";

/** The longest wait a request sits out rather than failing. */
const MAX_RETRY_WAIT = 10_000;

/** When the rate limit a token ran into ends, by token and API, so nothing is asked in vain until then. */
const limits = new BoundedCache<number>(1000);

/** A file a JSON body carries as a base64 string, encoded as it streams, so it is sent once. */
export class Base64Content {
  /** Opens the file's bytes, only once the body is sent. */
  readonly open: () => ReadableStream<Uint8Array>;
  /** Their exact count, which the length of the body follows from. */
  readonly size: number;

  constructor(open: Base64Content["open"], size: number) {
    this.open = open;
    this.size = size;
  }
}

/** Encodes a stream as base64 between `head` and `tail`, the rest of each group of three bytes waiting for the next chunk. */
function base64Stream(head = "", tail = ""): TransformStream<Uint8Array, Uint8Array> {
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
function jsonPayload(value: unknown): Payload {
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

  return withLength(file.open().pipeThrough(base64Stream(head, tail)), length);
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

/** `value` as the provider was asked for it. */
function checked<T>(value: unknown, schema: z.ZodType<T>): T {
  const result = schema.safeParse(value);

  // The cause names the fields for the server log, without their values.
  if (!result.success) {
    throw new ApiError(502, "Invalid response from the Git provider.", { cause: result.error });
  }

  return result.data;
}

const readJson = async <T>(response: Response, schema: z.ZodType<T>): Promise<T> =>
  checked(await response.json().catch(() => undefined), schema);

const graphqlAnswer = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export class ApiClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly graphqlUrl: string;

  constructor(baseUrl: string, headers: Record<string, string>, graphqlUrl = "") {
    this.baseUrl = baseUrl;
    this.headers = headers;
    this.graphqlUrl = graphqlUrl;
  }

  send(request: ApiRequest): Promise<Response> {
    return this.request(this.urlOf(request), request);
  }

  private urlOf({ path, query }: ApiRequest): string {
    const url = new URL(joinUrl(this.baseUrl, path));

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;

      for (const item of typeof value === "object" ? value : [value]) {
        url.searchParams.append(key, String(item));
      }
    }

    return url.href;
  }

  private async request(
    url: string,
    { method = "GET", body, accept, headers, allow, upload = false }: Omit<ApiRequest, "path">,
  ): Promise<Response> {
    for (let retried = false; ; retried = true) {
      await this.untilAllowed(url);

      const sent = body === undefined ? undefined : jsonPayload(body);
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
      const response = await upstreamFetch(url, init, { slow: upload });

      if (response.ok || allow?.includes(response.status)) return response;

      const error = await apiError(response);
      const wait = (error.retryAfter ?? Infinity) * 1000;

      if (error.status === 429) this.hold(url, response, wait);

      // A rate limit refuses a request before it takes effect, so a short one is sat out once, a write included.
      // An overload may strike midway, so only a read is sent again then.
      // A streamed file is spent, so whoever holds it sends it again.
      const repeatable =
        (method === "GET" || error.status === 429) &&
        (sent === undefined || typeof sent.body === "string");

      if (!repeatable || retried || wait > MAX_RETRY_WAIT) throw error;

      await sleep(wait);
    }
  }

  /** What a limit of this token is kept under, GitHub counting GraphQL apart. */
  private limitKey(graphql: boolean): string {
    return [this.baseUrl, this.headers.authorization, graphql].join("\0");
  }

  /**
   * Holds back every request of the token until its limit is over, since GitHub bans who keeps asking.
   * A limit of one endpoint names no quota and holds back nothing else.
   */
  private hold(url: string, { headers }: Response, wait: number): void {
    if (!headers.has("x-ratelimit-limit") && !headers.has("ratelimit-limit")) return;

    // Only a spent quota is that of one API.
    const spent = headers.get("x-ratelimit-remaining") === "0";

    for (const graphql of spent ? [url === this.graphqlUrl] : [false, true]) {
      const key = this.limitKey(graphql);

      // A shorter limit does not end a longer one.
      limits.set(key, Math.max(limits.get(key) ?? 0, Date.now() + wait));
    }
  }

  /** Sits out what is left of a short limit, and fails at once for a longer one. */
  private async untilAllowed(url: string): Promise<void> {
    const wait = (limits.get(this.limitKey(url === this.graphqlUrl)) ?? 0) - Date.now();

    if (wait <= 0) return;

    if (wait > MAX_RETRY_WAIT) {
      throw passingError(429, "The Git provider's rate limit is reached.", wait);
    }

    await sleep(wait);
  }

  async json<T>(schema: z.ZodType<T>, request: ApiRequest): Promise<T> {
    return readJson(await this.send(request), schema);
  }

  /** The data of a GraphQL query, whose errors arrive with a 200. `partial` accepts what came beside them. */
  async graphql<T>(
    schema: z.ZodType<T>,
    query: string,
    variables: Record<string, unknown>,
    partial = false,
  ): Promise<T> {
    const response = await this.request(this.graphqlUrl, {
      method: "POST",
      body: { query, variables },
    });
    const { data, errors } = await readJson(response, graphqlAnswer);
    const message = errors?.map((error) => error.message).join(", ");

    if (message) {
      const wait = retryWait(response, message);

      if (wait !== undefined) {
        this.hold(this.graphqlUrl, response, wait);

        throw passingError(429, message, wait);
      }

      if (!partial || data == null) {
        throw new ApiError(502, `The Git provider refused a query: ${message}`);
      }
    }

    return checked(data, schema);
  }

  /** Follow pagination without sending credentials to an upstream-provided URL. */
  async pages<T, Item>(
    schema: z.ZodType<T>,
    request: ApiRequest,
    items: (result: T) => Item[],
  ): Promise<Item[]> {
    const all: Item[] = [];

    for (let page = 1; ; page++) {
      const response = await this.send({
        ...request,
        query: { ...request.query, per_page: 100, ...(page > 1 && { page }) },
      });
      all.push(...items(await readJson(response, schema)));

      // GitHub links the next page, GitLab numbers it.
      const more =
        hasLinkRelation(response.headers.get("link"), "next") ||
        response.headers.get("x-next-page");

      if (!more) return all;
    }
  }

  /** A call made for its effect, whose body is released unread. */
  async run(request: ApiRequest): Promise<void> {
    await (await this.send(request)).body?.cancel();
  }
}
