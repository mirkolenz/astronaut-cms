import { useEffect } from "react";
import { loadWebmcp } from "virtual:astronaut-cms/admin-features";

/**
 * Keeps the tools registered while the admin is mounted, where the browser has WebMCP.
 * Chrome needs the origin trial token or `chrome://flags/#enable-webmcp-testing` for it.
 */
export function useWebmcpTools(): void {
  useEffect(() => {
    const context = document.modelContext;

    if (!loadWebmcp || !context) return;

    const controller = new AbortController();

    void loadWebmcp().then(({ exposeTools }) => exposeTools(context, controller.signal));

    return () => controller.abort();
  }, []);
}
