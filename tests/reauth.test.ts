import { afterEach, expect, it, vi } from "vitest";
import {
  activateSession,
  announceSignedOut,
  isLapsed,
  sessionSignal,
  subscribeLapse,
  waitForSignIn,
  watchSignIn,
} from "@/client/lib/reauth";
import { SESSION_CHANNEL } from "@/shared/auth";

class TestChannel {
  static channels = new Set<TestChannel>();
  onmessage?: (event: MessageEvent) => void;
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
    TestChannel.channels.add(this);
  }

  postMessage(data: object): void {
    for (const peer of TestChannel.channels) {
      if (peer !== this && peer.name === this.name) {
        peer.onmessage?.(new MessageEvent("message", { data }));
      }
    }
  }

  close(): void {
    TestChannel.channels.delete(this);
  }
}

afterEach(() => {
  announceSignedOut();
  TestChannel.channels.clear();
  vi.unstubAllGlobals();
});

it("rechecks a signed-out page once when another tab signs into the same admin", () => {
  vi.stubGlobal("BroadcastChannel", TestChannel);
  const reload = vi.fn();
  watchSignIn("/cms", reload);
  new TestChannel(`${SESSION_CHANNEL}:/other`).postMessage({ type: "signed-in" });
  const tab = new TestChannel(`${SESSION_CHANNEL}:/cms`);
  tab.postMessage({ type: "signed-out" });
  expect(reload).not.toHaveBeenCalled();

  tab.postMessage({ type: "signed-in" });
  tab.postMessage({ type: "signed-in" });
  expect(reload).toHaveBeenCalledOnce();
});

it("resumes the original editor and shuts down when another tab signs out or in as someone else", async () => {
  vi.stubGlobal("BroadcastChannel", TestChannel);
  const root = "/cms";
  const close = vi.fn();
  activateSession({ actor: "21:alice", login: "alice" }, root, close);
  const unsubscribe = subscribeLapse(() => {});

  const otherTab = new TestChannel(`${SESSION_CHANNEL}:${root}`);

  try {
    const waiting = waitForSignIn();
    expect(isLapsed()).toBe(true);
    otherTab.postMessage({ type: "signed-in", actor: "21:alice" });
    await expect(waiting).resolves.toBeUndefined();

    const interrupted = waitForSignIn(new AbortController().signal);
    otherTab.postMessage({ type: "signed-out" });
    await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
    expect(close).toHaveBeenCalledOnce();
    expect(sessionSignal()?.aborted).toBe(true);

    activateSession({ actor: "21:alice", login: "alice" }, root, close);
    otherTab.postMessage({ type: "signed-in", actor: "39:bob" });
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});
