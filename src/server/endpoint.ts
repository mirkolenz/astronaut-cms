/** Astro-route shell over `handler.ts`, one injected route covering every CMS API path. */
import type { APIRoute } from "astro";
import { guardAdminPage, handle } from "@/server/handler";

export const prerender = false;

/** The whole API for one request, also what the dev server calls without a route around it. */
export { guardAdminPage, handle };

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
