/**
 * Signing in again without leaving the page.
 *
 * A session can lapse with the tab open, the CMS's own or that of an access
 * proxy in front of the site, and reloading would throw away whatever the
 * editor has not saved. So the request that found out waits instead, while the
 * admin has the editor sign in again in another tab, which a click has to open.
 * That tab ends on the admin marked as such and says so over
 * {@link SIGNED_IN_CHANNEL}, and every waiting request is sent again.
 *
 * Kept free of dependencies, since the bootstrap reaches it through `apiFetch`.
 */
import { SIGNED_IN_CHANNEL } from "@/shared/auth";

let lapse: Promise<void> | null = null;

/** The admin's prompt, which is what makes waiting worth it: before it mounts, nobody would ask. */
const listeners = new Set<() => void>();

const changed = (): void => {
  for (const listener of listeners) listener();
};

/** Whether the editor is being asked to sign in again. */
export const isLapsed = (): boolean => lapse != null;

/** For `useSyncExternalStore`, which is also what tells this module the prompt is there. */
export function subscribeLapse(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/**
 * Settles once the editor signed in again, shared by every request that found
 * the session lapsed. Null before the admin mounted, when nothing could ask.
 */
export function signedInAgain(): Promise<void> | null {
  if (listeners.size === 0) return null;

  if (lapse) return lapse;

  lapse = new Promise<void>((resolve) => {
    const channel = new BroadcastChannel(SIGNED_IN_CHANNEL);

    channel.onmessage = () => {
      channel.close();
      lapse = null;
      changed();
      resolve();
    };
  });
  changed();

  return lapse;
}

/** Tells every tab of this admin that the editor signed in again. */
export function announceSignedIn(): void {
  const channel = new BroadcastChannel(SIGNED_IN_CHANNEL);

  channel.postMessage(null);
  channel.close();
}
