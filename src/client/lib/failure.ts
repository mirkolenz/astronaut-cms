import { z } from "astro/zod";
import { diagnosticSchema } from "@/shared/diagnostics";
import { ERROR_CODES, type Failure } from "@/shared/errors";

export const failureBodySchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    validation: z.array(diagnosticSchema).optional(),
    retryAfter: z.number().optional(),
  }),
});

/** The refusal a response carries, or undefined for an answer the CMS did not send, such as a host's error page. */
export async function readFailure(response: Response): Promise<Failure | undefined> {
  return failureBodySchema.safeParse(await response.json().catch(() => null)).data?.error;
}
