/**
 * A failed turn, described for the editor. The stream carries an error only as
 * text, so the report travels as JSON and is decoded where it is shown.
 */
import { APICallError, RetryError } from "ai";
import { z } from "astro/zod";
import { errorMessage } from "@/shared/errors";
import { TurnTooLargeError } from "@/client/lib/ai/history";

const ERROR_KINDS = [
  "unreachable",
  "disconnected",
  "tooLarge",
  "busy",
  "server",
  "rejected",
  "failed",
] as const;

type ErrorKind = (typeof ERROR_KINDS)[number];

const reportSchema = z.object({
  kind: z.enum(ERROR_KINDS),
  /** The explanation, absent when the kind says all there is. */
  message: z.string().optional(),
  /** The raw chain, for a bug report. */
  details: z.string(),
});

type ErrorReport = z.infer<typeof reportSchema>;

/** The error and its causes, outermost first, a retried request continuing with its last error. */
function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];

  for (let current = error; current !== undefined && !chain.includes(current);) {
    chain.push(current);
    current = RetryError.isInstance(current)
      ? current.lastError
      : Error.isError(current)
        ? current.cause
        : undefined;
  }

  return chain;
}

function kindOf(call: APICallError | undefined, chain: unknown[]): ErrorKind {
  const status = call?.statusCode;

  if (chain.some((cause) => cause instanceof TurnTooLargeError)) return "tooLarge";

  // fetch rejects with a TypeError when the connection fails or breaks, wrapped by the SDK or not.
  if (chain.some((cause) => cause instanceof TypeError)) {
    return status === undefined ? "unreachable" : "disconnected";
  }

  if (status === undefined) return "failed";

  if (status === 413) return "tooLarge";

  if (status === 429) return "busy";

  if (status >= 500) return "server";

  return status >= 400 ? "rejected" : "failed";
}

/** Describes a failed turn by the structure of the SDK's errors, not their messages. */
function describeError(error: unknown): ErrorReport {
  const chain = causes(error);
  const call = chain.find((cause): cause is APICallError => APICallError.isInstance(cause));
  const kind = kindOf(call, chain);
  const details = chain.map((cause) =>
    Error.isError(cause) ? `${cause.name}: ${cause.message}` : String(cause),
  );

  if (call) details.push(`${call.statusCode ?? "-"} ${call.url}`);

  return {
    kind,
    message:
      kind === "unreachable" || kind === "disconnected" ? undefined : errorMessage(call ?? error),
    details: details.join("\n\n"),
  };
}

/** The report as the text a stream error carries. The full error also goes to the console. */
export function encodeError(error: unknown): string {
  console.error("[astronaut-cms] AI assistant request failed:", error);

  return JSON.stringify(describeError(error));
}

/** The report of a chat's error, which arrives as its encoded text unless it failed before the stream. */
export function errorReport(error: Error): ErrorReport {
  try {
    return reportSchema.parse(JSON.parse(error.message));
  } catch {
    return describeError(error);
  }
}
