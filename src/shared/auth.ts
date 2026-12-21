/** Where the CMS server lives and what it needs from the environment, shared so the browser addresses the injected routes. */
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

/**
 * What {@link API_SESSION} answers, declared here so the client can name the shape without the server.
 * `config` is present for a recognised editor and absent for everyone else, which doubles as "signed in".
 */
export interface SessionState {
  /** Where the sign-in link goes. */
  loginUrl: string;
  /** Whether the shell should start the redirect without waiting for a click. */
  autoLogin: boolean;
  /** Why nobody can sign in, or why this session stopped counting. */
  error?: string;
  /** The account this tab was opened under. */
  editor?: { actor: string; login: string };
  /** Sent only to a recognised editor: it is an inventory of the deployment. */
  config?: CmsClientConfig;
}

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

/** Carried by every CMS response, so the admin can tell it from an access proxy's, and says whether the CMS refused for want of a session. */
export const ANSWER_HEADER = "x-astronaut-cms";

export const ANSWERED = "answered";
export const SIGNED_OUT = "signed-out";

/** Every reason a sign-in can fail with the text shown for it, a closed set so a link cannot put words on the CMS's origin. */
const SIGN_IN_ERRORS = {
  expired: "The sign-in link expired. Try again.",
  denied: "Sign-in was cancelled at the provider.",
  access: "Ask the site owner for permission to edit this website.",
  busy: "Too many sign-in attempts. Wait a moment and try again.",
  failed: "Sign-in failed. Try again or contact the site owner.",
} as const;

export type SignInError = keyof typeof SIGN_IN_ERRORS;

const signInErrors: ReadonlyMap<string, string> = new Map(Object.entries(SIGN_IN_ERRORS));

/** The text for a reason the admin page was given, or undefined for anything else. */
export const signInErrorText = (code: string | null): string | undefined =>
  code == null ? undefined : signInErrors.get(code);
