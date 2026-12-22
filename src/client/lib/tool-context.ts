/** The site as the admin knows it, which the tool catalog and the reference scan are bound to. */
import { components } from "virtual:astronaut-cms/user-config";
import { call } from "@/client/lib/api";
import config from "@/client/lib/config";
import type { ToolContext } from "@/shared/tools/types";

// Safe at module scope, as `bootstrap.ts` fills `config` before the admin chunk is imported.
export const toolContext: ToolContext = { call, config: { ...config, components } };
