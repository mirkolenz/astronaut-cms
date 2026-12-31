/** Astro-route shell over `handler.ts`, one injected route covering every CMS API path. */
import type { APIRoute } from "astro";
import { client, server } from "virtual:astronaut-cms/server";
import { homePath } from "@/server/authentication";
import { AdminAccessError, adminUrl, ProxyIdentity } from "@/server/access-proxy";
import { ERROR_STATUS } from "@/server/errors";
import { failureOf } from "@/server/failures";
import { handle } from "@/server/handler";
import { HARDENING_HEADERS } from "@/shared/http";

export const prerender = false;

/** The whole API for one request, also what the dev server calls without a route around it. */
export { handle, homePath };

/** Only routing, browser policy and public notice links belong on the sign-in page. */
const shell = {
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

/** What the admin page renders, which it only gets once the request passed the host and proxy checks, or their refusal. */
export async function openShell(request: Request): Promise<typeof shell | Response> {
  try {
    adminUrl(request);
    await ProxyIdentity.verify(request);

    return shell;
  } catch (error) {
    if (!(error instanceof AdminAccessError)) throw error;

    return new Response(failureOf(error).message, {
      status: ERROR_STATUS.forbidden,
      headers: { ...HARDENING_HEADERS, "cache-control": "private, no-store" },
    });
  }
}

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
