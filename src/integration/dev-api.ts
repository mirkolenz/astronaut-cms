/**
 * The CMS API served from Node by `astro dev` itself, for local storage.
 *
 * An adapter may render on demand in a runtime other than Node, such as workerd
 * for `@astrojs/cloudflare`, where `node:fs` cannot see the project. The working
 * tree is only reachable from Node, so the API runs in a Node environment of its
 * own and answers before the adapter's handler sees the request. Every adapter
 * takes this path, so the demo exercises the one a Workers site runs.
 */
import type { IncomingMessage } from "node:http";
import { createRequestFromNodeRequest, writeResponse } from "astro/app/node";
import {
  createRunnableDevEnvironment,
  type EnvironmentOptions,
  type RunnableDevEnvironment,
  type ViteDevServer,
} from "vite";
import { isWithin } from "@/server/storage/paths";

/** The Vite environment the dev API runs in. */
export const DEV_API_ENVIRONMENT = "astronaut_cms";

type Endpoint = typeof import("@/server/endpoint");

export const devApiEnvironment: EnvironmentOptions = {
  consumer: "server",
  // The package imports the virtual modules, so Vite has to transform it rather
  // than hand it to Node.
  resolve: { noExternal: ["astronaut-cms"] },
  dev: { createEnvironment: (name, config) => createRunnableDevEnvironment(name, config) },
};

/** Whether a request is for `path` or anything below it, whatever its query. */
export const requestsPath = (req: IncomingMessage, path: string): boolean =>
  isWithin(req.url?.split("?")[0] ?? "/", path);

/**
 * Answers every request below `apiPath` from the dev API environment, except
 * those below `pagesPath`, whose handlers are the site's and run where the
 * adapter renders, as they do once deployed.
 */
export function serveDevApi(server: ViteDevServer, apiPath: string, pagesPath: string): void {
  const environment = server.environments[DEV_API_ENVIRONMENT] as RunnableDevEnvironment;

  server.middlewares.use((req, res, next) => {
    if (!requestsPath(req, apiPath) || requestsPath(req, pagesPath)) return next();

    // Astro's own bridge, the one its Node adapter serves production with, so
    // a browser that goes away aborts `request.signal` and cancels the body.
    // Created before the import resolves, since a body stream aborted meanwhile
    // can no longer become a `Request`.
    const request = createRequestFromNodeRequest(req);

    environment.runner
      .import<Endpoint>("astronaut-cms/endpoint")
      .then(({ handle }) => handle(request, req.socket.remoteAddress))
      .then((response) => writeResponse(response, res))
      // An aborted request has nobody left to answer, so its error is no failure.
      .catch((error: unknown) => (request.signal.aborted ? res.destroy() : next(error)));
  });
}
