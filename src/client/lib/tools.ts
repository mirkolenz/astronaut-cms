/**
 * The tool catalog, bound to the admin's own runtime.
 *
 * Every binding (the in-app assistant's AI SDK tool set, the WebMCP surface)
 * projects this one object, so a tool added to the catalog reaches all of them
 * and none of them can offer something the others do not.
 */
import { components } from "virtual:astronaut-cms/user-config";
import { call } from "@/client/lib/api";
import config from "@/client/lib/config";
import { createCmsTools } from "@/shared/tools/catalog";
import type { AnyCmsTool, ToolConfig } from "@/shared/tools/types";

// Safe at module scope: `bootstrap.ts` fills `config` in place before the admin
// chunk is imported.
export const toolConfig: ToolConfig = { ...config, components };

export const cmsToolCatalog = createCmsTools({ call, config: toolConfig });

const WRITE_LOCK = "astronaut-cms:writes";

/**
 * Runs a tool of the catalog, for every binding. Reads run at once, writes one at a time
 * in the order they were called, also across tabs, so a write that reads first, such as an edit,
 * never interleaves with another, and every commit builds on the one before it.
 * A write still waiting when `signal` aborts never runs.
 */
export function runTool(tool: AnyCmsTool, input: unknown, signal?: AbortSignal): Promise<unknown> {
  return tool.annotations?.readOnly
    ? tool.execute(input)
    : navigator.locks.request(WRITE_LOCK, { signal }, () => tool.execute(input));
}
