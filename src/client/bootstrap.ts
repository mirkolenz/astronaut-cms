/** Keep the signed-out path independent of the editor and its site configuration. */
import "@/client/jitless";
import {
  ADMIN_ROOT_ID,
  ADMIN_SIGNIN_ID,
  API_SESSION,
  ERROR_PARAM,
  SIGNED_IN_PARAM,
  type SessionError,
  type SessionState,
} from "@/shared/auth";
import { signInText } from "@/shared/sign-in";
import { setConfig } from "@/client/lib/config";
import { adminRoot, apiFetch, apiUrl, signInUrl } from "@/client/lib/routes";
import { activateSession, sessionSignal, watchSignIn } from "@/client/lib/reauth";

const root = document.getElementById(ADMIN_ROOT_ID);
const panel = document.getElementById(ADMIN_SIGNIN_ID);

const darkMode = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", darkMode.matches);
applyTheme();
darkMode.addEventListener("change", applyTheme);

function signIn(reason?: SessionError | "load"): void {
  if (!panel) return;

  const page = new URL(location.href);
  const text = signInText[panel.lang === "de" ? "de" : "en"];
  // Only show predefined messages, never text supplied in a link.
  const notices = new Map(Object.entries(text.errors));
  const message = notices.get(reason ?? page.searchParams.get(ERROR_PARAM) ?? "");

  if (page.searchParams.has(ERROR_PARAM)) {
    page.searchParams.delete(ERROR_PARAM);
    history.replaceState(history.state, "", page);
  }

  document.documentElement.lang = panel.lang;
  const alert = panel.querySelector<HTMLElement>('[role="alert"]');
  const button = panel.querySelector("button");

  if (alert && message) {
    alert.textContent = message;
    alert.hidden = false;
  }

  if (button) {
    if (reason === "load") button.textContent = text.retry;

    button.onclick = () =>
      reason === "load" ? location.reload() : location.assign(signInUrl(page));
  }

  panel.hidden = false;

  if (reason !== "load") watchSignIn(adminRoot().root, () => location.reload());
}

async function start(): Promise<void> {
  if (!root) return;

  // Otherwise found once the admin renders text, which would then change its font.
  void document.fonts.load(getComputedStyle(document.body).font, "A").catch(() => {});

  const response = await apiFetch(apiUrl(API_SESSION), { headers: { accept: "application/json" } });

  if (!response.ok) return signIn("load");

  const state: SessionState = await response.json();

  if (!state.editor) return signIn(state.error);

  let unmount: (() => void) | undefined;
  activateSession(state.editor, adminRoot().root, () => {
    unmount?.();
    signIn();
  });

  // A sign-in another tab started. Leave this tab usable where the browser refuses to close it.
  const page = new URL(location.href);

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

void start().catch(() => signIn("load"));
