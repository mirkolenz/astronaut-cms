/** The site as the admin knows it, which the tool catalog and the reference scan are bound to. */
import { call } from "@/client/lib/api";
import { config } from "@/client/lib/config";
import type { ToolContext } from "@/shared/tools/types";

export const toolContext: ToolContext = { call, config: config };
