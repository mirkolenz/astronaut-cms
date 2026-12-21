/**
 * Signing in again without leaving the page.
 *
 * A session can lapse with the tab open, the CMS's own or that of an access
 * proxy in front of the site, and reloading would throw away whatever the
 * editor has not saved. So the request that found out waits instead, while the
 * admin has the editor sign in again in another tab, which a click has to open.
 * Every admin tab announces its editor over {@link SESSION_CHANNEL} as it loads.
 * The same editor resumes a waiting tab, another one closes it, since the cookie
 * the tab would send now belongs to someone else.
 *
 * Kept free of dependencies, since the bootstrap reaches it through `apiFetch`.
 */
import { SESSION_CHANNEL, type SessionState } from "@/shared/auth";
import { abortable } from "@/client/lib/abort";

const LAPSED_MESSAGE =
  "The session has expired, either the CMS's own or that of an access proxy in front " +
  "of this site. Reload the page to sign in again.";

/** The failure of a request whose session lapsed where nobody can sign in again. */
export const lapsedError = (): Error => new Error(LAPSED_MESSAGE);

type Editor = NonNullable<SessionState["editor"]>;
type SessionEvent = { type: "signed-in"; actor: string } | { type: "signed-out" };

interface ActiveSession {
  editor: Editor;
  controller: AbortController;
  channel: BroadcastChannel;
  closeAdmin: () => void;
  lapse?: PromiseWithResolvers<void>;
}

// Keep the aborted signal after sign-out to stop any work that starts late.
let session: { signal: AbortSignal; active?: ActiveSession } | undefined;

const channelFor = (loginUrl: string): BroadcastChannel =>
  new BroadcastChannel(`${SESSION_CHANNEL}:${new URL(loginUrl, location.href).pathname}`);

export const currentEditor = (): Editor | undefined => session?.active?.editor;

export const sessionSignal = (): AbortSignal | undefined => session?.signal;

export function withSessionSignal(signal?: AbortSignal | null): AbortSignal | undefined {
  const active = sessionSignal();

  return signal && active ? AbortSignal.any([signal, active]) : (signal ?? active);
}

function closeSession(): void {
  const active = session?.active;

  if (!active) return;

  session = { signal: active.controller.signal };
  active.controller.abort();
  active.channel.close();
  active.closeAdmin();
}

/** Announces the editor to every other tab of this admin and follows their sign-ins and sign-outs. */
export function activateSession(user: Editor, loginUrl: string, close: () => void): void {
  const controller = new AbortController();
  const channel = channelFor(loginUrl);
  session = {
    signal: controller.signal,
    active: { editor: user, controller, channel, closeAdmin: close },
  };
  channel.onmessage = onSessionEvent;
  channel.postMessage({ type: "signed-in", actor: user.actor } satisfies SessionEvent);
}

function onSessionEvent({ data }: MessageEvent<SessionEvent>): void {
  if (data?.type === "signed-out") {
    closeSession();

    return;
  }

  const active = session?.active;

  if (data?.type !== "signed-in" || !active) return;

  if (data.actor !== active.editor.actor) {
    closeSession();

    return;
  }

  if (active.lapse) {
    const lapse = active.lapse;
    active.lapse = undefined;
    changed();
    lapse.resolve();
  }
}

/** Clears this tab immediately and tells every other mounted tab to do the same. */
export function announceSignedOut(): void {
  session?.active?.channel.postMessage({ type: "signed-out" } satisfies SessionEvent);
  closeSession();
}

/** The admin's prompt, which is what makes waiting worth it: before it mounts, nobody would ask. */
const listeners = new Set<() => void>();

const changed = (): void => {
  for (const listener of listeners) listener();
};

/** Whether the editor is being asked to sign in again. */
export const isLapsed = (): boolean => session?.active?.lapse != null;

/** For `useSyncExternalStore`, which is also what tells this module the prompt is there. */
export function subscribeLapse(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** Waits until the editor signed in again, or fails where nobody can be asked or `signal` aborts. */
export async function waitForSignIn(signal?: AbortSignal | null): Promise<void> {
  const waiting = withSessionSignal(signal);
  waiting?.throwIfAborted();
  const active = session?.active;

  if (!waiting || !active || listeners.size === 0) throw lapsedError();

  if (!active.lapse) {
    active.lapse = Promise.withResolvers<void>();
    changed();
  }

  await abortable(active.lapse.promise, waiting);
}
