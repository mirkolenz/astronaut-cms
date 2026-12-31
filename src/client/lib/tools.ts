/** The tool catalog bound to the admin's runtime, which the assistant and WebMCP both project. */
import { call } from "@/client/lib/api";
import { toolContext } from "@/client/lib/tool-context";
import { createCmsTools } from "@/shared/tools/catalog";
import type { AgentCall, AnyCmsTool } from "@/shared/tools/types";

// Every write of a tool is the assistant's, or an outside agent's, rather than the editor's.
export const agentCall: AgentCall = (op, input) => call(op, input, true);

export const cmsToolCatalog = createCmsTools({ ...toolContext, call: agentCall });

const WRITE_LOCK = "astronaut-cms:writes";

/**
 * Runs a tool of the catalog. Reads run at once, writes one at a time in call order, also across tabs,
 * so every commit builds on the one before it. A write still waiting when `signal` aborts never runs.
 */
export function runTool(tool: AnyCmsTool, input: unknown, signal?: AbortSignal): Promise<unknown> {
  return tool.annotations?.readOnly
    ? tool.execute(input, signal)
    : navigator.locks.request(WRITE_LOCK, { signal }, () => tool.execute(input, signal));
}
