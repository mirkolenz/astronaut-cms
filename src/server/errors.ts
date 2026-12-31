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
  staleReferences: 412,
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

/** What a request of entry data may hold, which is text. A media upload takes its own route. */
export const MAX_DATA_BYTES = 4 * 1024 * 1024;

/** The body as JSON, a malformed one being the caller's mistake rather than a failure of the server. */
export async function readJson(
  message: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<unknown> {
  const body = await readBody(message, maxBytes);

  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError("Malformed request body.", "invalid");
  }
}

/** A failed call to an upstream API, a Git provider or the object store, with the status it answered. */
export class ApiError extends HttpError {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions & { retryAfter?: number }) {
    super(message, codeOfStatus(status), options);
    this.name = "ApiError";
    this.status = status;
  }
}

const failureSchema = z.object({ message: z.unknown().optional(), error: z.unknown().optional() });

/** GitLab often answers with an object or a list of messages, which reads as its JSON. */
const reason = (value: unknown): string | undefined =>
  typeof value === "string" ? value : value == null ? undefined : JSON.stringify(value);

/** The wait of a rate limit that names none, the least GitHub asks for. */
const UNNAMED_LIMIT_WAIT = 60_000;

/** What the headers of an answer ask to wait in milliseconds, undefined where they do not say. */
function askedWait(headers: Headers): number | undefined {
  const after = headers.get("retry-after");

  if (after) {
    const seconds = Number(after);
    const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(after) - Date.now();

    if (Number.isFinite(wait)) return Math.max(wait, 0);
  }

  // GitHub names the end of a spent hourly quota in epoch seconds instead.
  const reset =
    headers.get("x-ratelimit-remaining") === "0" && Number(headers.get("x-ratelimit-reset"));

  return reset ? Math.max(reset * 1000 - Date.now(), 0) : undefined;
}

/**
 * Whether an answer is a rate limit's. GitHub also sends one as a 403, and to a query as a 200 with
 * an error, where at times only the `message` tells it apart.
 */
function isRateLimited({ ok, status, headers }: Response, message = ""): boolean {
  if (status === 429) return true;

  if (status !== 403 && !(ok && message)) return false;

  return (
    headers.has("retry-after") ||
    headers.get("x-ratelimit-remaining") === "0" ||
    /rate limit/i.test(message)
  );
}

/** How long a rate limit or an overloaded upstream asks to wait in milliseconds, undefined for any other answer. */
export function retryWait(response: Response, message?: string): number | undefined {
  const asked = askedWait(response.headers);

  if (isRateLimited(response, message)) return asked ?? UNNAMED_LIMIT_WAIT;

  return response.status === 503 ? asked : undefined;
}

/** A failure that passes after `wait` milliseconds. */
export const passingError = (status: number, message: string, wait: number): ApiError =>
  new ApiError(status, message, { retryAfter: Math.ceil(wait / 1000) });

/** The failure an upstream's non-OK response stands for, a rate limit being a 429 whatever its status. Other bodies read as the status line. */
export async function apiError(response: Response, label?: string): Promise<ApiError> {
  const { status, statusText } = response;
  const body = failureSchema.safeParse(await response.json().catch(() => null)).data;
  const reported = reason(body?.message) ?? reason(body?.error) ?? `${status} ${statusText}`;
  const message = label ? `${label}: ${reported}` : reported;
  const wait = retryWait(response, reported);

  if (wait === undefined) return new ApiError(status, message);

  return passingError(status === 503 ? status : 429, message, wait);
}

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
