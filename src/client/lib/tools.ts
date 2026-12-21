/** The tool catalog bound to the admin's runtime, which the assistant and WebMCP both project. */
import { components } from "virtual:astronaut-cms/user-config";
import { call } from "@/client/lib/api";
import config from "@/client/lib/config";
import { createCmsTools } from "@/shared/tools/catalog";
import type { AnyCmsTool, CmsCall, ToolConfig } from "@/shared/tools/types";

// Safe at module scope, as `bootstrap.ts` fills `config` before the admin chunk is imported.
export const toolConfig: ToolConfig = { ...config, components };

// Every write of a tool is the assistant's, or an outside agent's, rather than the editor's.
const assistantCall: CmsCall = (op, input) => call(op, input, true);

export const cmsToolCatalog = createCmsTools({ call: assistantCall, config: toolConfig });

const WRITE_LOCK = "astronaut-cms:writes";

/**
 * Runs a tool of the catalog. Reads run at once, writes one at a time in call order, also across tabs,
 * so every commit builds on the one before it. A write still waiting when `signal` aborts never runs.
 */
export function runTool(tool: AnyCmsTool, input: unknown, signal?: AbortSignal): Promise<unknown> {
  return tool.annotations?.readOnly
    ? tool.execute(input)
    : navigator.locks.request(WRITE_LOCK, { signal }, () => tool.execute(input));
}
