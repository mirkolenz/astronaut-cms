/** Astro-route shell over `handler.ts`, one injected route covering every CMS API path. */
import type { APIRoute } from "astro";
import { client, server } from "virtual:astronaut-cms/server";
import { guardAdminPage, handle, homePath } from "@/server/handler";

export const prerender = false;

/** The whole API for one request, also what the dev server calls without a route around it. */
export { guardAdminPage, handle };

/** Only routing, browser policy and public notice links belong on the sign-in page. */
export const shell = {
  homePath,
  locale: client.locale,
  local: server.storage.type === "local",
  privacyUrl: server.privacyUrl,
  legalNoticeUrl: server.legalNoticeUrl,
  root: server.root,
  trailingSlash: server.trailingSlash,
  originTrialToken: server.originTrialToken,
  uploadOrigin: server.media?.s3.origin,
  mediaOrigin: server.media && new URL(server.media.publicUrl).origin,
};

const route: APIRoute = (context) => {
  let address: string | undefined;

  try {
    address = context.clientAddress;
  } catch {
    // Some adapters throw when no peer is available. Sign-in then uses one shared budget.
  }

  return handle(context.request, address);
};

export const GET = route;
export const POST = route;
export const PUT = route;
