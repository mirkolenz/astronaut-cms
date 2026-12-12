import { z } from "astro/zod";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import config from "@/client/lib/config";
import type { AiModel } from "@/integration/config-schema";
import { REASONING_EFFORTS, type ReasoningEffort } from "@/shared/ai";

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

// A stored choice the config no longer offers falls back to the default, since
// the relay refuses a model outside its list.
const storedSettings = z
  .object({
    model: z
      .string()
      .refine((model) => models.some(({ id }) => id === model))
      .catch(DEFAULTS.model),
    effort: z.enum([...REASONING_EFFORTS, "provider-default"]).catch(DEFAULTS.effort),
  })
  .catch(DEFAULTS);

// The composer writes these and the agent reads them per call. Persisted so the
// selection is not lost when the dev server reloads the page after a content edit.
export const useAiSettingsStore = create<AiSettingsState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setModel: (model) => set({ model }),
      setEffort: (effort) => set({ effort }),
    }),
    {
      name: "astronaut-cms:ai-settings",
      storage: createJSONStorage(() => sessionStorage),
      partialize: ({ model, effort }): AiSettings => ({ model, effort }),
      merge: (stored, current) => ({ ...current, ...storedSettings.parse(stored) }),
    },
  ),
);
