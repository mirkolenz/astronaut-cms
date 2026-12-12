import { API_BASE } from "@/shared/auth";

/**
 * The AI relay, as the browser addresses it. It sits under the CMS API so one
 * injected route covers everything and one session cookie authenticates it. The
 * browser talks to it as an OpenAI-compatible endpoint, so the provider appends
 * `/chat/completions` itself.
 */
export const AI_API_BASE = `${API_BASE}/ai`;

/** Default maximum model/tool round-trips per assistant turn. */
export const DEFAULT_AI_MAX_STEPS = 24;

/** Reasoning efforts a model may offer, which OpenAI-compatible gateways take as `reasoning_effort`. */
export const REASONING_EFFORTS = ["low", "medium", "high"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
