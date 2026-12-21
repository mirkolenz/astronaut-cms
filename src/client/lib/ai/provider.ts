import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { adminRoot, apiFetch, apiUrl } from "@/client/lib/routes";
import { AI_API_BASE } from "@/shared/ai";
import { conformTrailingSlash } from "@/shared/url";

/** The SDK appends its path to the base without the host's trailing slash, so the final URL is conformed. */
export const relayFetch: typeof fetch = (input, init) =>
  apiFetch(
    input instanceof Request
      ? input
      : conformTrailingSlash(String(input), adminRoot().trailingSlash),
    init,
  );

/**
 * Inference goes to the relay on this site, which holds the deployment's
 * credential and is authenticated by the same session cookie as every other
 * CMS call. It speaks the OpenAI-compatible protocol, so the provider appends
 * `/chat/completions` itself.
 */
export const aiProvider = createOpenAICompatible({
  name: "astronaut-cms",
  baseURL: apiUrl(AI_API_BASE),
  fetch: relayFetch,
  includeUsage: true,
});
