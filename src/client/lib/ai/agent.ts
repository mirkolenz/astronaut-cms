import { ToolLoopAgent, isStepCount } from "ai";
import { DEFAULT_AI_MAX_STEPS } from "@/shared/ai";
import { effortFor, modelConfig, useAiSettingsStore } from "@/client/stores/ai-settings-store";
import { config } from "@/client/lib/config";
import { boundHistory, requestBudget } from "@/client/lib/ai/history";
import { aiProvider } from "@/client/lib/ai/provider";
import { SYSTEM_PROMPT } from "@/client/lib/ai/system-prompt";
import { askTools } from "@/client/lib/ai/ask";
import { todoTools } from "@/client/lib/ai/todo";
import { cmsTools } from "@/client/lib/ai/tools";

// Read from the panel store on every call (via `prepareCall`) so one agent
// outlives model and effort switches instead of being recreated.
function callSettings() {
  const { model, effort } = useAiSettingsStore.getState();
  const chosen = modelConfig(model);

  return {
    model: aiProvider.chatModel(chosen?.id ?? ""),
    reasoning: effortFor(chosen, effort),
  };
}

// What one step's messages may take, the rest left to the system prompt and the tool schemas.
const historyBudget = requestBudget(3 / 4);
const { ai } = config;

// The whole agent loop runs in the browser: each step streams from the model
// (through the relay) and executes its tool calls locally against the storage
// backend, so the agent inherits exactly the user's permissions and the
// draft-branch + PR review flow. The relay only ever sees raw, stateless
// inference requests.
export const cmsAgent = new ToolLoopAgent({
  // Placeholder for a required setting: `prepareCall` supplies the real model on
  // every call, so this value is never used to run one.
  model: aiProvider.chatModel(ai?.models[0]?.id ?? ""),
  instructions: SYSTEM_PROMPT,
  tools: { ...cmsTools, ...todoTools, ...askTools },
  stopWhen: isStepCount(ai?.maxSteps ?? DEFAULT_AI_MAX_STEPS),
  maxOutputTokens: ai?.limits.maxOutputTokens,
  // Once, so a gateway that cannot be reached fails in seconds rather than after a long wait.
  maxRetries: 1,
  // A gateway that stops answering fails the step rather than hanging the turn. The first
  // chunk may take minutes, as a gateway can hold back a reasoning model's thinking.
  timeout: { firstChunkMs: 300_000, chunkMs: 60_000 },
  prepareStep: ({ messages }) => ({ messages: boundHistory(messages, historyBudget) }),
  prepareCall: (settings) => ({ ...settings, ...callSettings() }),
});
