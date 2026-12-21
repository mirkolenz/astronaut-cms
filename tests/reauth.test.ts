import { afterEach, expect, it, vi } from "vitest";
import {
  activateSession,
  announceSignedOut,
  isLapsed,
  sessionSignal,
  subscribeLapse,
  waitForSignIn,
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

it("resumes the original editor and shuts down when another tab signs out or in as someone else", async () => {
  vi.stubGlobal("BroadcastChannel", TestChannel);
  vi.stubGlobal("location", new URL("https://admin.example/cms"));
  const login = "/cms/api/login";
  const close = vi.fn();
  activateSession({ actor: "21:alice", login: "alice" }, login, close);
  const unsubscribe = subscribeLapse(() => {});

  const otherTab = new TestChannel(`${SESSION_CHANNEL}:${login}`);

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

    activateSession({ actor: "21:alice", login: "alice" }, login, close);
    otherTab.postMessage({ type: "signed-in", actor: "39:bob" });
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});
