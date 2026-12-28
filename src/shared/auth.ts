/** Where the CMS server lives and what it needs from the environment, shared so the browser addresses the injected routes. */
import { version } from "../../package.json";
import type { CmsClientConfig } from "@/integration/types";

/** The element the shell renders and the admin mounts into, carrying the site's routing. */
export const ADMIN_ROOT_ID = "astronaut-cms-root";

/** The shell's own sign-in panel, which the bootstrap reveals when there is no session. */
export const ADMIN_SIGNIN_ID = "astronaut-cms-signin";

/** Where the CMS is mounted unless `mountPoint` says otherwise, relative to the site `base`. */
export const DEFAULT_MOUNT_POINT = "/cms";

// Every path is relative to the CMS root, the site `base` joined with the `mountPoint`.

/** Base of the CMS API, which takes precedence over the admin's own routes. */
export const API_BASE = "/api";

/** Injected-route pattern covering every CMS API path (see `server/endpoint.ts`). */
export const API_PATTERN = `${API_BASE}/[...path]`;

/** Injected-route pattern covering every route of the admin, which routes in the browser. */
export const ADMIN_PATTERN = "/[...path]";

/** The API's paths: all but the session probe and the sign-in dance are one operation on {@link API_RPC}. */
export const API_SESSION = `${API_BASE}/session`;

export const API_LOGIN = `${API_BASE}/login`;
export const API_CALLBACK = `${API_BASE}/callback`;
export const API_LOGOUT = `${API_BASE}/logout`;
export const API_RPC = `${API_BASE}/rpc`;

/** Path of the notices of the packages the admin bundles. */
export const LICENSES_PATH = "/THIRD_PARTY_LICENSES.txt";

/** Operations one {@link API_RPC} request may carry, which the browser and the server have to agree on. */
export const MAX_BATCH_OPS = 20;
/** Media bytes, addressed as `${API_MEDIA}/<library>/<library path>`. */
export const API_MEDIA = `${API_BASE}/media`;
/** Upload bytes, for a store the server cannot hand the browser a URL to. */
export const API_UPLOAD = `${API_BASE}/upload`;
/** Requests of the site's pages as `${API_PAGES}/<key>/<path>`, run in the adapter's runtime. */
export const API_PAGES = `${API_BASE}/pages`;

/** Only a verified editor receives site configuration. */
export type SessionState =
  | { editor: null; error?: SessionError }
  | { editor: { actor: string; login: string }; config: CmsClientConfig };

/** The OAuth client secret of the configured GitHub App or GitLab application, which also derives the session cookie's key. */
export const GITHUB_CLIENT_SECRET_ENV = "ASTRONAUT_CMS_GITHUB_CLIENT_SECRET";
export const GITLAB_CLIENT_SECRET_ENV = "ASTRONAUT_CMS_GITLAB_CLIENT_SECRET";

/** The admin page a sign-in returns to, as a parameter of {@link API_LOGIN}. */
export const RETURN_PARAM = "return";

/** Why a sign-in failed, as a parameter of the admin page it returns to. */
export const ERROR_PARAM = "error";

/** Marks the admin page a sign-in started from another tab returns to, which then tells the asking tab over {@link SESSION_CHANNEL}. */
export const SIGNED_IN_PARAM = "signed-in";

export const SESSION_CHANNEL = "astronaut-cms-session";

/**
 * Carried by every CMS response, so the admin can tell it from an access proxy's.
 * Names the version of the CMS, or says that it refused for want of a session.
 */
export const ANSWER_HEADER = "x-astronaut-cms";

/** Compiled into the server and the admin, so an open tab can tell that it is outdated. */
export const VERSION: string = version;

export const SIGNED_OUT = "signed-out";

export type SessionError = "misconfigured" | "remote" | "revoked";
export type SignInError = "expired" | "denied" | "access" | "failed";
