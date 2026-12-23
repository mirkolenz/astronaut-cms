/**
 * A stateless streaming proxy between the browser-side agent loop and the configured AI gateway.
 * Each request is one model call, so no serverless duration limit can cut a turn in half.
 */
import type { AiServerConfig } from "@/integration/types";
import { gatewayEndpoint } from "@/ai/gateway";
import { codeOfStatus, HttpError, readJson } from "@/server/errors";
import { upstreamFetch } from "@/server/upstream";
import { RateLimiter } from "@/shared/rate-limit";
import { getSecret } from "astro:env/server";
import { errorMessage } from "@/shared/errors";
import { readBody } from "@/shared/http";
import { z } from "astro/zod";

/** The chat completion fields the admin's model client sends. Anything else is dropped, so `n` cannot multiply the cost. */
const FORWARDED = [
  "messages",
  "tools",
  "tool_choice",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "frequency_penalty",
  "presence_penalty",
  "response_format",
  "stop",
  "seed",
  "reasoning_effort",
  "verbosity",
] as const;

const requestBodySchema = z.object({
  ...Object.fromEntries(FORWARDED.map((field) => [field, z.unknown().optional()])),
  model: z.string(),
  stream: z.boolean().optional(),
});

/** Assistant turns one editor may start per minute. The request ceiling derives from `maxSteps`. */
const TURNS_PER_MINUTE = 4;

const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens"] as const;
const MAX_ERROR_BYTES = 16 * 1024;
/** Characters of the gateway's own words the editor is shown. */
const MAX_REASON = 300;

/** The request as forwarded, with an output ceiling imposed on every field that sets one, or on `max_tokens`. */
export function bounded(
  body: Record<string, unknown>,
  maxOutputTokens: number,
): Record<string, unknown> {
  const present = OUTPUT_FIELDS.filter((field) => field in body);
  const clamped = Object.fromEntries(
    (present.length > 0 ? present : (["max_tokens"] as const)).map((field) => {
      const asked = body[field];

      return [
        field,
        typeof asked === "number" ? Math.min(asked, maxOutputTokens) : maxOutputTokens,
      ];
    }),
  );

  return { ...body, ...clamped };
}

/** An OpenAI-style error body. Its code names its kind, which is no secret. */
const gatewayErrorSchema = z.object({
  error: z.object({ code: z.unknown().optional(), message: z.string().optional() }),
});

function gatewayError(detail: string) {
  try {
    return gatewayErrorSchema.safeParse(JSON.parse(detail)).data?.error;
  } catch {
    // An HTML error page, say.
    return undefined;
  }
}

/** A gateway refusal as the browser sees it. The credential is the server's, so a refused one is no lapsed session. */
function gatewayFailure(status: number, detail: string, key?: string): HttpError {
  const { code: kind, message = "" } = gatewayError(detail) ?? {};

  if (status === 413 || kind === "context_length_exceeded") {
    return new HttpError(
      "The conversation is too long for the model. Start a new chat.",
      "tooLarge",
    );
  }

  if (status === 401 || status === 403) {
    return new HttpError(
      "The AI gateway refused the server's credential. Check its configuration.",
      "invalid",
    );
  }

  const code = codeOfStatus(status);
  // The gateway's words on one bounded line, without the server's key should they repeat it.
  const reason = (key ? message.replaceAll(key, "***") : message)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_REASON);
  const failed =
    code === "rateLimited"
      ? "The AI gateway is rate limiting requests. Wait a moment and try again."
      : `The AI gateway ${code === "upstream" ? "failed with" : "rejected the request with"} HTTP ${status}.`;

  return new HttpError(reason ? `${failed} It said: ${reason}` : failed, code);
}

const tooManyRequests = (retryAfter: number): HttpError =>
  new HttpError("Too many assistant requests. Wait a moment and try again.", "rateLimited", {
    retryAfter,
  });

/** The relay of a deployment's assistant, with a per-editor rate ceiling bound to `caller`. */
export function createRelay(
  ai: AiServerConfig,
): (request: Request, caller: string) => Promise<Response> {
  const limiter = new RateLimiter(ai.maxSteps * TURNS_PER_MINUTE);

  return async (request, caller) => {
    const retryAfter = limiter.count(caller);

    if (retryAfter) throw tooManyRequests(retryAfter);

    return forward(request, ai);
  };
}

async function forward(request: Request, ai: AiServerConfig): Promise<Response> {
  const { limits, models } = ai;
  const result = requestBodySchema.safeParse(await readJson(request, limits.maxRequestBytes));

  if (!result.success) throw new HttpError("A request object with a model is required.", "invalid");

  const body = result.data;

  // Without an explicit model, the gateway would pick one outside the list.
  if (!models.some(({ id }) => id === body.model)) {
    throw new HttpError(`Model not allowed: ${body.model}`, "invalid");
  }

  let gateway: ReturnType<typeof gatewayEndpoint>;
  try {
    // From static config and the server's environment, so nothing reaches the browser.
    gateway = gatewayEndpoint(ai.gateway, (source) =>
      "env" in source ? getSecret(source.env) : (request.headers.get(source.header) ?? undefined),
    );
  } catch (err) {
    console.error("[astronaut-cms] Failed to resolve AI gateway.");

    // Not a status the SDK retries, since only the deployment can fix it.
    throw new HttpError(errorMessage(err, "Gateway not configured"), "invalid");
  }

  let upstream: Response;
  try {
    upstream = await upstreamFetch(
      gateway.url,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...gateway.headers },
        body: JSON.stringify(bounded(body, limits.maxOutputTokens)),
        // Cancelled with the browser's request instead of streaming on unread.
        signal: request.signal,
      },
      { slow: true },
    );
  } catch {
    if (request.signal.aborted) throw new HttpError("The request was cancelled.", "invalid");

    console.error("[astronaut-cms] Failed to reach AI gateway.");

    throw new HttpError("Could not reach the AI gateway.", "upstream");
  }

  if (!upstream.ok) {
    const detail = await readBody(upstream, MAX_ERROR_BYTES).catch(() => "");

    console.error(`[astronaut-cms] AI gateway returned HTTP ${upstream.status}.`);

    // The token of the `Bearer` header, absent for a gateway without a key.
    throw gatewayFailure(upstream.status, detail, gateway.headers.authorization?.split(" ")[1]);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": body.stream === true ? "text/event-stream" : "application/json",
      "cache-control": "private, no-store",
    },
  });
}
