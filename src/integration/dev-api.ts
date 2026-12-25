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
import { API_BASE, API_PAGES, API_RPC, API_UPLOAD } from "@/shared/auth";
import { HARDENING_HEADERS, WRITE_HEADER, sandboxedHeaders } from "@/shared/http";
import { mediaKind, servedContentType } from "@/shared/media";
import { GIT_SHA } from "@/shared/repo";
import { isLoopback, isWithinPath } from "@/shared/url";
import { DevBranch, type ManagedContent } from "@/server/storage/dev-branch";
import type { BranchOptions } from "@/server/storage/base";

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

export function cmsDevPlugin(
  root: string,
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
      serveDevApi(server, root, (blobRoute) =>
        DevBranch.open(rootDir, content, { blobRoute, builds, directory }),
      ),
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
      ...sandboxedHeaders(text ? "text/plain; charset=utf-8" : servedContentType(path)),
      // The URL names the object, whose bytes never change.
      "cache-control": "private, max-age=31536000, immutable",
    })
    .end(bytes);
}

/** Route local CMS requests through Vite's Node environment before the site's adapter. */
function serveDevApi(
  server: ViteDevServer,
  root: string,
  open: (blobRoute: string) => Promise<DevBranch>,
): void {
  const apiPath = join(root, API_BASE);
  const blobs = join(apiPath, "blob");
  // Taken as the server starts. A failure is every request's to report, not the server's.
  const opening = open(blobs);

  opening.catch(() => {});

  const pagesPath = join(root, API_PAGES);
  const rpc = join(root, API_RPC);
  const upload = join(root, API_UPLOAD);
  const environment = server.environments[DEV_API_ENVIRONMENT];

  if (!environment || !isRunnableDevEnvironment(environment)) {
    throw new Error("Missing CMS dev environment.");
  }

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
    // Astro strips the site's `base` from `req.url`, which the CMS's own paths include.
    const url = URL.parse(req.originalUrl ?? "/", "http://localhost");
    const path = url?.pathname ?? "/";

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

    if (req.method === "GET" && url && path === blobs) {
      return void opening.then((branch) => serveBlob(branch, url.searchParams, res)).catch(next);
    }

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
