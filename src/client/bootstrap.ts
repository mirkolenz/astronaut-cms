/**
 * What the admin page actually loads.
 *
 * The page itself is a static shell that reads no session, so this is where the
 * admin finds out who it belongs to. It asks the server, and only then imports
 * the admin: an anonymous visitor fetches this file and stops, rather than
 * pulling down the whole admin bundle and the deployment's configuration with
 * it.
 *
 * Keep this module small and keep its static imports trivial. Anything imported
 * at the top lands in the shell's chunk and is served to anyone who asks.
 */
import {
  ADMIN_ROOT_ID,
  ADMIN_SIGNIN_ID,
  API_SESSION,
  ERROR_PARAM,
  SIGNED_IN_PARAM,
  signInErrorText,
  type SessionState,
} from "@/shared/auth";
import { setConfig } from "@/client/lib/config";
import { apiFetch, apiUrl, returningTo } from "@/client/lib/routes";
import { announceSignedIn } from "@/client/lib/reauth";
import { errorMessage, readFailure } from "@/shared/errors";

const root = document.getElementById(ADMIN_ROOT_ID);
const panel = document.getElementById(ADMIN_SIGNIN_ID);

/** Reveals the shell's own sign-in panel, which is why nothing here builds markup. */
function signIn(loginUrl: string, error?: string): void {
  const link = panel?.querySelector("a");
  const message = panel?.querySelector("p");

  if (link) link.href = loginUrl;

  if (message && error) {
    message.textContent = error;
    message.hidden = false;
  }

  if (panel) panel.hidden = false;
}

async function start(): Promise<void> {
  if (!root) return;

  const response = await apiFetch(apiUrl(API_SESSION), { headers: { accept: "application/json" } });

  if (!response.ok) {
    const failure = await readFailure(response);

    throw new Error(failure?.message ?? `The CMS did not answer (${response.status}).`);
  }

  const state = (await response.json()) as SessionState;
  const page = new URL(window.location.href);
  // Why the last sign-in failed, as a code the callback chose. Only the text
  // shipped for a known code is shown, never the query string's own.
  const error = state.error ?? signInErrorText(page.searchParams.get(ERROR_PARAM));

  if (!state.config) {
    // Back to this page, without the error of the last attempt.
    page.searchParams.delete(ERROR_PARAM);
    const login = returningTo(state.loginUrl, page);

    // Nobody sees the button unless something has already gone wrong, where
    // redirecting again would only loop, or the editor has signed out.
    if (state.autoLogin && !error) {
      window.location.replace(login);

      return;
    }

    signIn(login, error);

    return;
  }

  // A sign-in another tab of the admin started, which that tab is waiting on.
  // Closed again, and left as an admin of its own where the browser refuses.
  if (page.searchParams.has(SIGNED_IN_PARAM)) {
    announceSignedIn();
    window.close();
    page.searchParams.delete(SIGNED_IN_PARAM);
    history.replaceState(history.state, "", page);
  }

  // Before the import, so a module that reads the config as it loads sees it.
  setConfig(state.config);

  const { mount } = await import("@/client/index");

  mount(root);
}

void start().catch((err: unknown) => {
  signIn("", errorMessage(err, "The CMS failed to load."));
});
