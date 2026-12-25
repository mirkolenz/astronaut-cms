/**
 * What the admin page actually loads. The shell reads no session, so this asks the server
 * who the admin belongs to and only then imports the admin, which an anonymous visitor never fetches.
 *
 * Keep its static imports trivial, as they land in the shell's chunk, served to anyone.
 */
// Here, since the bundler may order any schema ahead of it within the admin's chunks.
import "@/client/jitless";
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
import { activateSession, sessionSignal } from "@/client/lib/reauth";
import { errorMessage } from "@/shared/errors";

const root = document.getElementById(ADMIN_ROOT_ID);
const panel = document.getElementById(ADMIN_SIGNIN_ID);

/** Reveals the shell's own sign-in panel, which is why nothing here builds markup. */
function signIn(loginUrl: string, error?: string, label?: string): void {
  if (!panel) return;

  const link = panel.querySelector("a");
  const message = panel.querySelector("p");

  if (link) {
    link.href = loginUrl;

    if (label) link.textContent = label;
  }

  if (message) {
    message.textContent = error ?? "";
    message.hidden = !error;
  }

  panel.hidden = false;
}

async function start(): Promise<void> {
  if (!root) return;

  const response = await apiFetch(apiUrl(API_SESSION), { headers: { accept: "application/json" } });

  if (!response.ok) {
    const { readFailure } = await import("@/client/lib/failure");

    throw new Error((await readFailure(response))?.message ?? `HTTP ${response.status}`);
  }

  const state = (await response.json()) as SessionState;
  const { loginUrl } = state;
  const page = new URL(window.location.href);

  if (!state.editor) {
    // Display only known callback codes, never the query string's own text.
    const error = state.error ?? signInErrorText(page.searchParams.get(ERROR_PARAM));

    // Back to this page, without the error of the last attempt.
    page.searchParams.delete(ERROR_PARAM);
    const login = returningTo(loginUrl, page);

    // Nobody sees the button unless something has already gone wrong, where
    // redirecting again would only loop, or the editor has signed out.
    if (state.autoLogin && !error) {
      window.location.replace(login);

      return;
    }

    signIn(login, error);

    return;
  }

  let unmount: (() => void) | undefined;
  activateSession(state.editor, loginUrl, () => {
    unmount?.();
    signIn(returningTo(loginUrl, new URL(window.location.href)));
  });

  // A sign-in another tab of the admin started, which the activation above
  // resumed. Closed again, and left as an admin of its own where the browser refuses.
  if (page.searchParams.has(SIGNED_IN_PARAM)) {
    window.close();
    page.searchParams.delete(SIGNED_IN_PARAM);
    history.replaceState(history.state, "", page);
  }

  // Before the import, so a module that reads the config as it loads sees it.
  setConfig(state.config);

  const { mount } = await import("@/client/index");

  if (!sessionSignal()?.aborted) unmount = mount(root);
}

void start().catch((err: unknown) => {
  // Nothing says where to sign in, so the link loads the page again.
  signIn(
    window.location.href,
    `The CMS failed to load. If it keeps failing, ask whoever runs this site. (${errorMessage(err)})`,
    "Try again",
  );
});
