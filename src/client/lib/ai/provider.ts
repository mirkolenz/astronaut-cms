import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { apiFetch, apiUrl } from "@/client/lib/routes";
import { AI_API_BASE } from "@/shared/ai";

/**
 * Inference goes to the relay on this site, which holds the deployment's
 * credential and is authenticated by the same session cookie as every other
 * CMS call. It speaks the OpenAI-compatible protocol, so the provider appends
 * `/chat/completions` itself.
 */
export const aiProvider = createOpenAICompatible({
  name: "astronaut-cms",
  baseURL: apiUrl(AI_API_BASE),
  fetch: apiFetch,
  includeUsage: true,
});
