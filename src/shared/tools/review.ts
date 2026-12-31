/** How an agent outside the admin hands its changes over, since only the editor can publish them, in the CMS. */
import { z } from "astro/zod";
import { defineTool, type AgentCall } from "@/shared/tools/types";

/** The files of the changeset, as an agent needs them. */
export const pendingChanges = async (call: AgentCall) =>
  (await call("getChanges", {})).changes.map(({ path, kind, previousPath }) => ({
    path,
    kind,
    previousPath,
  }));

/** `open` shows the editor the review, or answers with its address where it cannot. */
export const reviewTool = (call: AgentCall, open: () => string | undefined) =>
  defineTool({
    title: "Request a review",
    description:
      "Ask the user to review and publish the pending changes, once yours are complete. This opens the review in the CMS or returns its `url`, which you then give to the user as a link. It publishes nothing. Afterwards getChanges tells what is still pending.",
    inputSchema: z.object({}),
    annotations: { readOnly: true, untrustedOutput: true },
    execute: async (_input, signal) => {
      const changes = await pendingChanges(call);

      signal?.throwIfAborted();

      return changes.length > 0 ? { changes, url: open() } : { error: "No changes are pending." };
    },
  });
