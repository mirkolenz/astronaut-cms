/** What a failure tells the caller, and what of it reaches the server log. */
import { ANSWER_HEADER, SIGNED_OUT, type SignInError } from "@/shared/auth";
import { ContentValidationError } from "@/shared/diagnostics";
import type { Failure } from "@/shared/errors";
import { BodyTooLargeError, IncompleteBodyError } from "@/shared/http";
import { RateLimiter } from "@/shared/rate-limit";
import { AdminAccessError } from "@/server/access-proxy";
import { ERROR_STATUS, HttpError } from "@/server/errors";
import { OAuthError } from "@/server/oauth";
import { MergeConflictError, StaleWriteError, isNotFound } from "@/server/storage/types";

// Bound log volume per reason and instance.
const securityLogs = new RateLimiter(5);

export function logSecurity(
  event: "signInFailed" | "signedOut" | "forbidden" | "rateLimited" | "invalidClientAddress",
  reason?: SignInError | "signIn" | AdminAccessError["reason"],
  cause?: unknown,
): void {
  if (securityLogs.count(reason ?? event)) return;

  console.warn({ source: "astronaut-cms", event, reason, cause });
}

/** How a thrown failure reads, ending the request or one operation of a batch, whose code is what the admin branches on. */
export function failureOf(err: unknown): Failure {
  const failure = classify(err);
  const { code } = failure;

  if (code === "signedOut" || code === "forbidden" || code === "rateLimited") {
    logSecurity(code, err instanceof AdminAccessError ? err.reason : undefined);
  } else if (code === "internal" || code === "upstream") {
    console.error("[astronaut-cms] Request failed:", err);
  }

  return failure;
}

function classify(err: unknown): Failure {
  if (err instanceof HttpError) {
    return { code: err.code, message: err.message, retryAfter: err.retryAfter };
  }

  if (err instanceof StaleWriteError) return { code: "staleVersion", message: err.message };
  if (err instanceof MergeConflictError) return { code: "mergeConflict", message: err.message };

  if (err instanceof ContentValidationError) {
    return { code: "invalid", message: err.message, validation: err.diagnostics };
  }

  if (err instanceof BodyTooLargeError) return { code: "tooLarge", message: err.message };

  if (err instanceof IncompleteBodyError || err instanceof OAuthError) {
    return { code: "invalid", message: err.message };
  }

  if (isNotFound(err)) return { code: "notFound", message: "Not found" };

  // What `upstreamFetch` gives up with when an upstream does not answer in time.
  if (Error.isError(err) && err.name === "TimeoutError") {
    return { code: "upstream", message: "The provider did not answer in time." };
  }

  // The detail is logged by `failureOf`, and may hold keys or internals the browser has no use for.
  return { code: "internal", message: "Request failed." };
}

export function toResponse(err: unknown): Response {
  const failure = failureOf(err);
  const response = Response.json({ error: failure }, { status: ERROR_STATUS[failure.code] });

  if (failure.code === "signedOut") response.headers.set(ANSWER_HEADER, SIGNED_OUT);

  if (failure.retryAfter !== undefined) {
    response.headers.set("retry-after", String(failure.retryAfter));
  }

  return response;
}
