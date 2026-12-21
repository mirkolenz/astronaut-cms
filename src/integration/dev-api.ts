/**
 * The CMS API served from Node by `astro dev` itself, for local storage.
 *
 * An adapter may render on demand in a runtime other than Node, such as workerd
 * for `@astrojs/cloudflare`, where `node:fs` cannot see the project. The working
 * tree is only reachable from Node, so the API runs in a Node environment of its
 * own and answers before the adapter's handler sees the request. Every adapter
 * takes this path, so the demo exercises the one a Workers site runs.
 */
import { createRequestFromNodeRequest, writeResponse } from "astro/app/node";
import { join } from "pathe";
import {
  createRunnableDevEnvironment,
  type EnvironmentOptions,
  type HotPayload,
  type Plugin,
  type RunnableDevEnvironment,
  type ViteDevServer,
} from "vite";
import { API_BASE, API_PAGES, API_RPC, API_UPLOAD } from "@/shared/auth";
import { WRITE_HEADER } from "@/shared/http";
import { isWithinPath } from "@/shared/url";
import { isLoopback } from "@/server/session";

/** The Vite environment the dev API runs in. */
export const DEV_API_ENVIRONMENT = "astronaut_cms";

const localPeers = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

type Endpoint = typeof import("@/server/endpoint");

const devApiEnvironment: EnvironmentOptions = {
  consumer: "server",
  // The package imports the virtual modules, so Vite has to transform it rather
  // than hand it to Node.
  resolve: { noExternal: ["astronaut-cms"] },
  dev: { createEnvironment: (name, config) => createRunnableDevEnvironment(name, config) },
};

export function cmsDevPlugin(root: string): Plugin {
  return {
    name: "astronaut-cms:dev",
    enforce: "post",
    config: () => ({ environments: { [DEV_API_ENVIRONMENT]: devApiEnvironment } }),
    configureServer: (server) => serveDevApi(server, root),
  };
}

/** Route local CMS requests through Vite's Node environment before the site's adapter. */
function serveDevApi(server: ViteDevServer, root: string): void {
  const apiPath = join(root, API_BASE);
  const pagesPath = join(root, API_PAGES);
  const rpc = join(root, API_RPC);
  const upload = join(root, API_UPLOAD);
  const environment = server.environments[DEV_API_ENVIRONMENT] as RunnableDevEnvironment;
  let writing = 0;
  let suppressUntil = 0;

  // Astro sends full reloads outside Vite's hotUpdate hook during content sync.
  // Keep the editor open after local writes while still invalidating modules.
  for (const { hot } of Object.values(server.environments)) {
    const send = hot.send.bind(hot);

    hot.send = (event: HotPayload | string, data?: unknown) => {
      if (typeof event === "string") return send(event, data);

      if (event.type === "full-reload" && (writing || Date.now() < suppressUntil)) return;

      send(event);
    };
  }

  server.middlewares.use((req, res, next) => {
    const path = URL.parse(req.url ?? "/", "http://localhost")?.pathname ?? "/";

    if (!isWithinPath(path, apiPath)) return next();

    // Validate the real Host before the Astro bridge can substitute localhost.
    const host = URL.parse(`http://${req.headers.host ?? ""}`);

    if (!host || !isLoopback(host) || !localPeers.has(req.socket.remoteAddress ?? "")) {
      res
        .writeHead(403, { "Content-Type": "text/plain" })
        .end("The local CMS API only accepts loopback connections.");
      return;
    }

    // Custom page handlers run in the site's own adapter.
    if (isWithinPath(path, pagesPath)) return next();

    if (
      (req.method === "PUT" && isWithinPath(path, upload)) ||
      (req.method === "POST" && isWithinPath(path, rpc) && req.headers[WRITE_HEADER] === "1")
    ) {
      writing++;
      res.once("close", () => {
        writing--;
        if (res.statusCode < 400) suppressUntil = Date.now() + 5000;
      });
    }

    // Astro's own bridge, the one its Node adapter serves production with, so
    // a browser that goes away aborts `request.signal` and cancels the body.
    // Created before the import resolves, since a body stream aborted meanwhile
    // can no longer become a `Request`.
    const request = createRequestFromNodeRequest(req, {
      allowedDomains: [{ hostname: host.hostname, ...(host.port && { port: host.port }) }],
    });

    environment.runner
      .import<Endpoint>("astronaut-cms/endpoint")
      .then(({ handle }) => handle(request, req.socket.remoteAddress))
      .then((response) => writeResponse(response, res))
      // An aborted request has nobody left to answer, so its error is no failure.
      .catch((error: unknown) => (request.signal.aborted ? res.destroy() : next(error)));
  });
}
