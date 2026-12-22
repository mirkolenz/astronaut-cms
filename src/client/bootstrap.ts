/**
 * What the admin page actually loads. The shell reads no session, so this asks the server
 * who the admin belongs to and only then imports the admin, which an anonymous visitor never fetches.
 *
 * Keep its static imports trivial, as they land in the shell's chunk, served to anyone.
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
import { activateSession, sessionSignal } from "@/client/lib/reauth";
import { errorMessage, readFailure } from "@/shared/errors";

const root = document.getElementById(ADMIN_ROOT_ID);
const panel = document.getElementById(ADMIN_SIGNIN_ID);

/** The configured contact, kept from the last session for a failure that comes before any config. */
const CONTACT_KEY = "astronaut-cms:contact";

// Storage is blocked in some browser settings, where nobody is named.
function rememberContact(contact: string | null): void {
  try {
    if (contact) localStorage.setItem(CONTACT_KEY, contact);
    else localStorage.removeItem(CONTACT_KEY);
  } catch {
    // Not remembered.
  }
}

function rememberedContact(): string | null {
  try {
    return localStorage.getItem(CONTACT_KEY);
  } catch {
    return null;
  }
}

/** Reveals the shell's own sign-in panel, which is why nothing here builds markup. */
function signIn(loginUrl: string, error?: string): void {
  const link = panel?.querySelector("a");
  const message = panel?.querySelector("p");

  if (link) link.href = loginUrl;

  if (message) {
    message.textContent = error ?? "";
    message.hidden = !error;
  }

  if (panel) panel.hidden = false;
}

async function start(): Promise<void> {
  if (!root) return;

  const response = await apiFetch(apiUrl(API_SESSION), { headers: { accept: "application/json" } });

  if (!response.ok) {
    throw new Error((await readFailure(response))?.message ?? `HTTP ${response.status}`);
  }

  const state = (await response.json()) as SessionState;
  const page = new URL(window.location.href);
  // Why the last sign-in failed, as a code the callback chose. Only the text
  // shipped for a known code is shown, never the query string's own.
  const error = state.error ?? signInErrorText(page.searchParams.get(ERROR_PARAM));

  if (!state.config || !state.editor) {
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

  let unmount: (() => void) | undefined;
  activateSession(state.editor, state.loginUrl, () => {
    unmount?.();
    signIn(returningTo(state.loginUrl, new URL(window.location.href)));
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
  rememberContact(state.config.contact);

  const { mount } = await import("@/client/index");

  if (!sessionSignal()?.aborted) unmount = mount(root);
}

void start().catch((err: unknown) => {
  const contact = rememberedContact() ?? "whoever runs this site";
  const link = panel?.querySelector("a");

  // Nothing says where to sign in, so the link loads the page again.
  if (link) link.textContent = "Try again";

  signIn(
    window.location.href,
    `The CMS failed to load. If it keeps failing, ask ${contact}. (${errorMessage(err)})`,
  );
});
