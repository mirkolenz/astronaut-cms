import { z } from "astro/zod";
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

  constructor(message: string, code: ErrorCode, options?: ErrorOptions) {
    super(message, options);
    this.name = "HttpError";
    this.code = code;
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

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }

  get code(): ErrorCode {
    return codeOfStatus(this.status);
  }
}

const failureSchema = z.object({ message: z.string().optional(), error: z.string().optional() });

/**
 * How long a rate limited answer asks to wait in milliseconds, Infinity when it does not say, and
 * undefined for no rate limit. GitHub spells an exhausted limit as a 403, `retry-after` is seconds or a date.
 */
export function rateLimitWait({ status, headers }: Response): number | undefined {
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

/**
 * The failure an upstream's non-OK response stands for. Both Git providers and
 * an LFS server answer with `{ message }`, anything else, an object store's XML
 * included, reads as its status line rather than as a body to relay. A rate
 * limit is a 429 whatever status it came as.
 */
export async function apiError(response: Response, label?: string): Promise<ApiError> {
  const body = failureSchema.safeParse(await response.json().catch(() => null)).data;
  const message = body?.message ?? body?.error ?? `${response.status} ${response.statusText}`;

  return new ApiError(
    rateLimitWait(response) === undefined ? response.status : 429,
    label ? `${label}: ${message}` : message,
  );
}

/** The response itself when it is OK, or the failure it stands for, under `label`. */
export async function ensureOk(response: Response, label: string): Promise<Response> {
  if (response.ok) return response;

  throw await apiError(response, label);
}
