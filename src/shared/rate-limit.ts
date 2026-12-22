/**
 * Per-caller request ceilings for what spends a shared credential, a sign-in or the assistant's gateway.
 * In memory and per warm instance, since a shared store would sit on the request path, which stops
 * a runaway agent loop or a flood, while the hard ceiling belongs at the gateway.
 */

import { Sweeper } from "@/shared/sweep";

const WINDOW_MS = 60_000;

interface Window {
  /** When counting starts over. */
  until: number;
  count: number;
}

export class RateLimiter {
  private readonly perMinute: number;
  private readonly callers = new Map<string, Window>();
  private readonly sweeper = new Sweeper();

  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }

  /** Counts a request of `caller`, throwing what `denied` makes of the seconds left once the minute is spent. */
  count(caller: string, denied: (retryAfter: number) => Error): void {
    const now = Date.now();

    this.sweeper.run(this.callers, now, (window) => window.until <= now);

    let window = this.callers.get(caller);

    if (!window || window.until <= now) {
      window = { until: now + WINDOW_MS, count: 0 };
      this.callers.set(caller, window);
    }

    if (window.count >= this.perMinute) throw denied(Math.ceil((window.until - now) / 1000));

    window.count++;
  }
}
