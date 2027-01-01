import type { AstroConfig } from "astro";
import type { IncomingMessage } from "node:http";
import type { Connect, Plugin } from "vite";
import { API_BASE, DEV_ADMIN_HOST, LICENSES_PATH } from "@/shared/auth";
import { isWithinPath, withoutTrailingSlash } from "@/shared/url";

/** Where the dev server keeps the admin's routes apart from the site's, relative to its `base`. */
export const DEV_MOUNT = "/_astronaut-cms";

/** The host a request names, which HTTP/2 carries apart, as a dev server with HTTPS speaks it. */
export const hostOf = ({ headers }: IncomingMessage): URL | null =>
  URL.parse(`http://${String(headers.host ?? headers[":authority"])}`);

const OWN_PATHS = [API_BASE, LICENSES_PATH];

/** Answers {@link DEV_ADMIN_HOST} from the routes below `mount`, all but the modules and assets Vite serves. */
export const devHostPlugin = (
  mount: string,
  trailingSlash: AstroConfig["trailingSlash"],
): Plugin => ({
  name: "astronaut-cms:dev-host",
  apply: "serve",
  enforce: "post",
  // Ahead of Astro's own handling of `base` and `trailingSlash`, which goes to the front as well.
  configureServer: (server) => () => {
    const handle: Connect.NextHandleFunction = (req, _res, next) => {
      const url = URL.parse(req.url ?? "/", "http://localhost");

      if (!url || hostOf(req)?.hostname !== DEV_ADMIN_HOST) return next();

      const own = OWN_PATHS.some((path) => isWithinPath(url.pathname, path));

      // Every page is the same one, which routes in the browser.
      if (own || req.headers.accept?.includes("text/html")) {
        const path = withoutTrailingSlash(mount + (own ? url.pathname : ""));
        req.url = path + (trailingSlash === "always" ? "/" : "") + url.search;
        // What the Cloudflare adapter and the local API read.
        req.originalUrl = req.url;
      }

      next();
    };

    server.middlewares.stack.unshift({ route: "", handle });
  },
});
