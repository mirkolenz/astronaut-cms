/** Astro-route shell over `handler.ts`, one injected route covering every CMS API path. */
import type { APIRoute } from "astro";
import { guardAdminPage, handle } from "@/server/handler";

export const prerender = false;

/** The whole API for one request, also what the dev server calls without a route around it. */
export { guardAdminPage, handle };

// Read unguarded, since an adapter that cannot tell throws, which beats callers silently sharing a budget.
const route: APIRoute = ({ request, clientAddress }) => handle(request, clientAddress);

export const GET = route;
export const POST = route;
export const PUT = route;
