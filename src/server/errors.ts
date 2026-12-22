import { z } from "astro/zod";
import { ContentValidationError } from "@/shared/diagnostics";
import { readBody } from "@/shared/http";
import type { ErrorCode } from "@/shared/errors";

/** The HTTP status each refusal reaches the browser with. */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  invalid: 400,
  signedOut: 401,
  forbidden: 403,
  notFound: 404,
  occupied: 409,
  mergeConflict: 409,
  staleVersion: 412,
  staleChangeset: 412,
  tooLarge: 413,
  rateLimited: 429,
  internal: 500,
  upstream: 502,
  pending: 503,
  awaitingApproval: 409,
  outdated: 409,
  blocked: 403,
};

/** An error with the code it reaches the browser as. */
export class HttpError extends Error {
  readonly code: ErrorCode;
  /** Seconds after which asking again may succeed, sent as `Retry-After`. */
  readonly retryAfter?: number;

  constructor(message: string, code: ErrorCode, options?: ErrorOptions & { retryAfter?: number }) {
    super(message, options);
    this.name = "HttpError";
    this.code = code;
    this.retryAfter = options?.retryAfter;
  }
}

/**
 * What an upstream's failure status means to the editor.
 * A 405 is a refusal, such as a protected branch declining a merge.
 */
export function codeOfStatus(status: number): ErrorCode {
  if (status === 401) return "signedOut";
  if (status === 403 || status === 405) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 429) return "rateLimited";

  return status >= 500 ? "upstream" : "invalid";
}

/** The body as JSON, a malformed one being the caller's mistake rather than a failure of the server. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const body = await readBody(request, maxBytes);

  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError("Malformed request body.", "invalid");
  }
}

/** A failed call to an upstream API, a Git provider or the object store, with the status it answered. */
export class ApiError extends Error {
  readonly status: number;
  /** Seconds a rate limit asks to wait. */
  readonly retryAfter?: number;

  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfter = retryAfter;
  }

  get code(): ErrorCode {
    return codeOfStatus(this.status);
  }
}

const failureSchema = z.object({ message: z.unknown().optional(), error: z.unknown().optional() });

/** GitLab often answers with an object or a list of messages, which reads as its JSON. */
const reason = (value: unknown): string | undefined =>
  typeof value === "string" ? value : value == null ? undefined : JSON.stringify(value);

/** How long a rate limited answer asks to wait in milliseconds, Infinity when it does not say, undefined for no rate limit. */
export function rateLimitWait({
  status,
  headers,
}: Pick<Response, "status" | "headers">): number | undefined {
  const header = headers.get("retry-after");
  const limited =
    status === 429 ||
    (status === 403 && (header !== null || headers.get("x-ratelimit-remaining") === "0"));

  if (!limited) return undefined;

  if (!header) return Infinity;

  const seconds = Number(header);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();

  return Number.isFinite(wait) ? Math.max(wait, 0) : Infinity;
}

/** The failure an upstream's non-OK response stands for, a rate limit being a 429 whatever its status. Other bodies read as the status line. */
export async function apiError(response: Response, label?: string): Promise<ApiError> {
  const body = failureSchema.safeParse(await response.json().catch(() => null)).data;
  const message =
    reason(body?.message) ?? reason(body?.error) ?? `${response.status} ${response.statusText}`;

  // GitHub may refuse for its secondary rate limit with a 403 that only the message tells apart.
  const wait =
    rateLimitWait(response) ??
    (response.status === 403 && /secondary rate limit/i.test(message) ? Infinity : undefined);

  return new ApiError(
    wait === undefined ? response.status : 429,
    label ? `${label}: ${message}` : message,
    retrySeconds(wait),
  );
}

/** A wait in milliseconds as the `Retry-After` to pass on, none where the upstream did not say. */
export const retrySeconds = (wait: number | undefined): number | undefined =>
  wait !== undefined && Number.isFinite(wait) ? Math.ceil(wait / 1000) : undefined;

/** The response itself when it is OK, or the failure it stands for, under `label`. */
export async function ensureOk(response: Response, label: string): Promise<Response> {
  if (response.ok) return response;

  throw await apiError(response, label);
}

/** The result of `lookup`, or undefined where the content it read is invalid, which a scan over many entries steps past. */
export async function parsable<T>(lookup: Promise<T>): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (error) {
    if (error instanceof ContentValidationError) return undefined;

    throw error;
  }
}
