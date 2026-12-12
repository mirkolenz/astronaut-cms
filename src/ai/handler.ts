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
import { z } from "astro/zod";

/**
 * The chat completion fields the admin's model client sends. Anything else is dropped, so a field
 * that multiplies what a request costs, `n` say, cannot get past the limits below.
 */
const FORWARDED = [
  "messages",
  "tools",
  "tool_choice",
  "stream",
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
});

/**
 * Assistant turns one editor may start per minute.
 * The request ceiling derives from `maxSteps`, so the two cannot contradict.
 */
const TURNS_PER_MINUTE = 4;

/** Requests one editor may have in flight at once. Streaming, so each is held for a while. */
const CONCURRENCY = 4;

const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

/**
 * The request as it is forwarded: the caller's own body with an output ceiling
 * imposed on every field that sets one, or on `max_tokens` when none does. A
 * completion the caller sizes is a bill the caller sizes, so the limit is
 * applied whether or not one was asked for.
 */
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

/** The part of an OpenAI-style error body that names its kind, which is no secret. */
const gatewayErrorSchema = z.object({ error: z.object({ code: z.string() }) });

function gatewayErrorCode(detail: string): string | undefined {
  try {
    return gatewayErrorSchema.safeParse(JSON.parse(detail)).data?.error.code;
  } catch {
    // An HTML error page, say.
    return undefined;
  }
}

/**
 * A gateway refusal as the browser sees it. The credential is the server's, so
 * a refused one is the deployment's to fix and must not read as a lapsed
 * session. Only rate limits and server errors keep a status the AI SDK
 * retries, since asking again cannot fix anything else.
 */
function gatewayFailure(status: number, detail: string): HttpError {
  if (status === 413 || gatewayErrorCode(detail) === "context_length_exceeded") {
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

  if (code === "rateLimited") {
    return new HttpError(
      "The AI gateway is rate limiting requests. Wait a moment and try again.",
      code,
    );
  }

  return new HttpError(
    `The AI gateway ${code === "upstream" ? "failed with" : "rejected the request with"} HTTP ${status}.`,
    code,
  );
}

/**
 * The relay of a deployment's assistant, answering the request of a signed-in
 * editor, the `caller` its per-editor ceilings bind to.
 */
export function createRelay(
  ai: AiServerConfig,
): (request: Request, caller: string) => Promise<Response> {
  const limiter = new RateLimiter({
    requests: ai.maxSteps * TURNS_PER_MINUTE,
    windowMs: 60_000,
    concurrency: CONCURRENCY,
  });

  return (request, caller) => relay(request, ai, limiter.acquire(caller));
}

async function relay(
  request: Request,
  ai: AiServerConfig,
  slot: ReturnType<RateLimiter["acquire"]>,
): Promise<Response> {
  if (!slot.ok) {
    throw new HttpError(
      slot.reason === "concurrency"
        ? "Too many assistant requests at once. Wait for the current one to finish."
        : "Too many assistant requests. Wait a moment and try again.",
      "rateLimited",
    );
  }

  // A cancelled request never reaches the stream's end, so the slot is freed
  // from here too. `release` is idempotent, so both paths may run.
  request.signal.addEventListener("abort", slot.release, { once: true });

  let response: Response;
  try {
    response = await forward(request, ai);
  } catch (err) {
    slot.release();

    throw err;
  }

  if (!response.ok || !response.body) {
    slot.release();

    return response;
  }

  // A streaming answer occupies the gateway until its last token, which is what
  // the concurrency limit is meant to bound, so the slot is held until the body
  // ends or is cancelled, not until its headers arrive.
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();

        if (done) {
          slot.release();
          controller.close();

          return;
        }

        controller.enqueue(value);
      } catch (err) {
        slot.release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      slot.release();
      await reader.cancel(reason);
    },
  });

  return new Response(body, response);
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
    console.error("[astronaut-cms] Failed to resolve AI gateway:", err);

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
        // Tie the upstream call to the browser's request: when the user stops a
        // run or navigates away, the gateway request is cancelled with it instead
        // of streaming on into a response nobody is reading.
        signal: request.signal,
      },
      { slow: true },
    );
  } catch (err) {
    if (request.signal.aborted) throw new HttpError("The request was cancelled.", "invalid");

    // A connection-level failure (gateway down, DNS, TLS) never reaches the
    // browser as a useful status, so log the full error and return a clear one.
    console.error(`[astronaut-cms] Failed to reach AI gateway at ${gateway.url}:`, err);

    throw new HttpError("Could not reach the AI gateway.", "upstream");
  }

  if (!upstream.ok) {
    // The body may quote the credential or be an HTML page, so it stays in the
    // server log and the browser learns only what kind of failure it was.
    const detail = await upstream.text();

    console.error(`[astronaut-cms] AI gateway returned HTTP ${upstream.status}: ${detail}`);

    throw gatewayFailure(upstream.status, detail);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "text/event-stream",
      "cache-control": "no-cache",
    },
  });
}
