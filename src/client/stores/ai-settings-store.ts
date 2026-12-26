import { create } from "zustand";
import { config } from "@/client/lib/config";
import type { AiModel } from "@/integration/config-schema";
import type { ReasoningEffort } from "@/shared/ai";

/** An effort, or none sent at all, so the gateway applies its own default. */
export type Effort = ReasoningEffort | "provider-default";

interface AiSettings {
  model: string;
  effort: Effort;
}

interface AiSettingsState extends AiSettings {
  setModel: (model: string) => void;
  setEffort: (effort: Effort) => void;
}

const models = config.ai?.models ?? [];

const DEFAULTS: AiSettings = { model: models[0]?.id ?? "", effort: "provider-default" };

/** The configured model of an id, the default one for an id the config no longer lists. */
export const modelConfig = (id: string): AiModel | undefined =>
  models.find((model) => model.id === id) ?? models[0];

/** The effort a call uses: the chosen one where the model takes it, the gateway's default otherwise. */
export const effortFor = (model: AiModel | undefined, effort: Effort): Effort =>
  effort !== "provider-default" && model?.reasoning?.includes(effort) ? effort : "provider-default";

// The composer writes these and the agent reads them per call, both for this page alone.
export const useAiSettingsStore = create<AiSettingsState>()((set) => ({
  ...DEFAULTS,
  setModel: (model) => set({ model }),
  setEffort: (effort) => set({ effort }),
}));
