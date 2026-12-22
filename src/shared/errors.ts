import { z } from "astro/zod";
import { diagnosticSchema } from "@/shared/diagnostics";

/**
 * What a thrown value says, or `fallback` when it is no error. `Error.isError`
 * also recognizes an error from another realm, such as Vite's module runner.
 */
export const errorMessage = (err: unknown, fallback = String(err)): string =>
  Error.isError(err) ? err.message : fallback;

/**
 * Why the CMS refused a request, which is what the admin branches on. The HTTP
 * status alone cannot say it, since a 409 is a merge conflict or an occupied
 * path and a 412 is any of three stale reads.
 */
const ERROR_CODES = [
  "invalid",
  "signedOut",
  "forbidden",
  "notFound",
  "occupied",
  "mergeConflict",
  "staleVersion",
  "staleChangeset",
  "staleReferences",
  "tooLarge",
  "rateLimited",
  "internal",
  "upstream",
  // A provider rule holds a write back: checks still running, an approval
  // missing, the draft behind production, or a rule only the site owner can change.
  "pending",
  "awaitingApproval",
  "outdated",
  "blocked",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const errorCodeSchema = z.enum(ERROR_CODES);

/** Why the CMS refused, read off an error carrying a known code, or undefined for anything else. */
export const errorCode = (error: unknown): ErrorCode | undefined =>
  Error.isError(error) && "code" in error ? errorCodeSchema.safeParse(error.code).data : undefined;

const failureSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  /** What the content itself got wrong, for a refusal it caused. */
  validation: z.array(diagnosticSchema).optional(),
});

/** A refusal as the CMS sends it, for a whole response or for one operation of a batch. */
export type Failure = z.infer<typeof failureSchema>;

/** A refusal as an error, keeping the code the UI reacts to. */
export class CmsError extends Error {
  readonly code: ErrorCode;
  /** Seconds after which the CMS says asking again may succeed. */
  readonly retryAfter?: number;

  constructor({ code, message }: Failure, retryAfter?: number) {
    super(message);
    this.name = "CmsError";
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const failureBodySchema = z.object({ error: failureSchema });

/** The refusal a response carries, or undefined for an answer the CMS did not send, such as a host's error page. */
export async function readFailure(response: Response): Promise<Failure | undefined> {
  return failureBodySchema.safeParse(await response.json().catch(() => null)).data?.error;
}
