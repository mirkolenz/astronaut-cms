/**
 * The CMS API served from Node by `astro dev` itself, for local storage. An
 * adapter may render in a runtime such as workerd, which cannot see the working
 * tree, so the API answers from a Node environment before the adapter's handler.
 */
import type { ServerResponse } from "node:http";
import { createRequestFromNodeRequest, writeResponse } from "astro/app/node";
import { join } from "pathe";
import {
  createRunnableDevEnvironment,
  type EnvironmentOptions,
  type HotPayload,
  type Plugin,
  isRunnableDevEnvironment,
  type ViteDevServer,
} from "vite";
import { hostOf } from "@/integration/dev-host";
import { API_BASE, API_PAGES, DEV_ADMIN_HOST } from "@/shared/auth";
import { HARDENING_HEADERS } from "@/shared/http";
import { mediaKind, servedContentType } from "@/shared/media";
import { GIT_SHA } from "@/shared/repo";
import { isWithinPath, withoutTrailingSlash } from "@/shared/url";
import { BLOB_ROUTE, DevBranch, type ManagedContent } from "@/server/storage/dev-branch";
import type { BranchOptions } from "@/server/storage/base";

/** The Vite environment the dev API runs in. */
export const DEV_API_ENVIRONMENT = "astronaut_cms";

/** How long after a write its reloads may still arrive. */
const RELOAD_GRACE_MS = 5000;

const localPeers = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

type Endpoint = typeof import("@/server/endpoint");

const devApiEnvironment: EnvironmentOptions = {
  consumer: "server",
  // The package imports the virtual modules, so Vite has to transform it rather
  // than hand it to Node.
  resolve: { noExternal: ["astronaut-cms"] },
  dev: { createEnvironment: (name, config) => createRunnableDevEnvironment(name, config) },
};

export function cmsDevPlugin(
  mount: string,
  rootDir: string,
  content: ManagedContent,
  { builds, cacheDir }: Pick<BranchOptions, "builds"> & { cacheDir: string },
): Plugin {
  const directory = join(cacheDir, "astronaut-cms/dev-index");

  return {
    name: "astronaut-cms:dev",
    enforce: "post",
    // Astro's content sync runs a server of its own, which would take another snapshot.
    apply: "serve",
    config: () => ({ environments: { [DEV_API_ENVIRONMENT]: devApiEnvironment } }),
    configureServer: (server) =>
      serveDevApi(server, mount, DevBranch.open(rootDir, content, { builds, directory })),
  };
}

/** A version a review names, shown as a Git host shows a file, never run as a page. */
async function serveBlob(branch: DevBranch, params: URLSearchParams, res: ServerResponse) {
  const id = params.get("id") ?? "";
  const path = params.get("path") ?? "";

  // Only an object id, since git would read a revision such as `HEAD:.env` as well.
  if (!GIT_SHA.test(id)) return void res.writeHead(404).end();

  const bytes = await branch.blob(id, path);
  const text = mediaKind(path) === "file" && !bytes.includes(0);

  res
    .writeHead(200, {
      ...HARDENING_HEADERS,
      "content-type": text ? "text/plain; charset=utf-8" : servedContentType(path),
      // The URL names the object, whose bytes never change.
      "cache-control": "private, max-age=31536000, immutable",
    })
    .end(bytes);
}

/** Route local CMS requests through Vite's Node environment before the site's adapter. */
function serveDevApi(
  server: ViteDevServer,
  mount: string,
  // Taken as the server starts. A failure is every request's to report, not the server's.
  opening: Promise<DevBranch>,
): void {
  const environment = server.environments[DEV_API_ENVIRONMENT];

  if (!environment || !isRunnableDevEnvironment(environment)) {
    throw new Error("Missing CMS dev environment.");
  }

  let branch: DevBranch | undefined;

  opening.then(
    (opened) => (branch = opened),
    () => {},
  );

  // Astro sends full reloads outside Vite's hotUpdate hook during content sync.
  // Keep the editor open after local writes while still invalidating modules.
  for (const { hot } of Object.values(server.environments)) {
    const send = hot.send.bind(hot);

    hot.send = (event: HotPayload | string, data?: unknown) => {
      if (typeof event === "string") return send(event, data);

      if (event.type === "full-reload" && branch?.wroteWithin(RELOAD_GRACE_MS)) return;

      send(event);
    };
  }

  server.middlewares.use((req, res, next) => {
    // Astro strips the site's `base` from `req.url`, which `mount` includes.
    const url = URL.parse(req.originalUrl ?? "/", "http://localhost");

    if (!url || !isWithinPath(url.pathname, mount + API_BASE)) return next();

    const path = withoutTrailingSlash(url.pathname.slice(mount.length));

    // Validate the real Host before the Astro bridge can substitute localhost.
    const host = hostOf(req);

    if (host?.hostname !== DEV_ADMIN_HOST || !localPeers.has(req.socket.remoteAddress ?? "")) {
      res
        .writeHead(403, { "Content-Type": "text/plain" })
        .end(`The local CMS API only answers at ${DEV_ADMIN_HOST} and on this computer.`);

      return;
    }

    // Custom page handlers run in the site's own adapter.
    if (isWithinPath(path, API_PAGES)) return next();

    if (req.method === "GET" && path === BLOB_ROUTE) {
      return void opening.then((branch) => serveBlob(branch, url.searchParams, res)).catch(next);
    }

    req.url = req.originalUrl;

    // Astro's own bridge, so an aborted browser cancels `request.signal`.
    // Created before the import resolves, since a body aborted meanwhile can no longer become a `Request`.
    const request = createRequestFromNodeRequest(req, {
      allowedDomains: [{ hostname: host.hostname, ...(host.port && { port: host.port }) }],
    });

    Promise.all([environment.runner.import<Endpoint>("astronaut-cms/endpoint"), opening])
      .then(([{ handle }, branch]) => handle(request, req.socket.remoteAddress, branch))
      .then((response) => writeResponse(response, res))
      // An aborted request has nobody left to answer, so its error is no failure.
      .catch((error: unknown) => (request.signal.aborted ? res.destroy() : next(error)));
  });
}
