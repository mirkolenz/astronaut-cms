import { z } from "zod";
import { readBody } from "@/shared/http";

/** An error with the HTTP status it should reach the browser as. */
export class HttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** The body as JSON, a malformed one being the caller's mistake rather than a failure of the server. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const body = await readBody(request, maxBytes);

  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError("Malformed request body.", 400);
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
}

const failureSchema = z.object({ message: z.string().optional(), error: z.string().optional() });

/**
 * The failure an upstream's non-OK response stands for. Both Git providers and
 * an LFS server answer with `{ message }`, anything else, an object store's XML
 * included, reads as its status line rather than as a body to relay.
 */
export async function apiError(response: Response, label?: string): Promise<ApiError> {
  const body = failureSchema.safeParse(await response.json().catch(() => null)).data;
  const message = body?.message ?? body?.error ?? `${response.status} ${response.statusText}`;

  return new ApiError(response.status, label ? `${label}: ${message}` : message);
}

/** The response itself when it is OK, or the failure it stands for, under `label`. */
export async function ensureOk(response: Response, label: string): Promise<Response> {
  if (response.ok) return response;

  throw await apiError(response, label);
}
