/** A REST client for one Git provider, over `fetch` alone, since the provider SDKs are too heavy for Workers. */
import { hasLinkRelation } from "@/shared/http";
import { apiError, rateLimitWait } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import { joinUrl } from "@/shared/url";

/** The longest rate limit wait a read sits out rather than failing. */
const MAX_RETRY_WAIT = 10_000;

interface ApiRequest {
  /** Appended to the base URL. Interpolate and encode path segments before passing them. */
  path: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  body?: unknown;
  /** Overrides the client's default, e.g. to select a provider media type. */
  accept?: string;
  headers?: Record<string, string>;
  /** Failure statuses answered as a response rather than thrown, e.g. a 416 to relay. */
  allow?: number[];
  /** Carries a file's bytes, so the upstream is given the upload timeout to receive them. */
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

    const init: RequestInit = {
      method,
      headers: {
        ...this.headers,
        ...headers,
        ...(accept && { accept }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    };
    const attempt = () => upstreamFetch(url, init, { slow: upload });
    let response = await attempt();
    const wait = method === "GET" || method === "HEAD" ? rateLimitWait(response) : undefined;

    // A read is safe to repeat, so a short rate limit is sat out once.
    if (wait !== undefined && wait <= MAX_RETRY_WAIT) {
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
    return (await this.send(request)).json() as Promise<T>;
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

  /** A call made for its effect, whose body is of no interest. */
  async run(request: ApiRequest): Promise<void> {
    await this.send(request);
  }
}
