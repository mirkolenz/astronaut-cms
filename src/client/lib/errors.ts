/**
 * Failures as the admin catches them. Apart from `api.ts`, so the query client
 * can decide on retries without importing what the API client imports.
 */
import { ContentValidationError } from "@/shared/diagnostics";
import type { ErrorCode, Failure } from "@/shared/errors";

/** A refusal from the CMS server, keeping the code the UI reacts to. */
export class CmsError extends Error {
  readonly code: ErrorCode;

  constructor({ code, message }: Failure) {
    super(message);
    this.name = "CmsError";
    this.code = code;
  }
}

/** Whether asking again could succeed: a network failure or an upstream one, never a refusal. */
export const isTransient = (error: unknown): boolean =>
  error instanceof CmsError
    ? error.code === "upstream"
    : !(error instanceof ContentValidationError);
