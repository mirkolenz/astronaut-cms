/**
 * Per-caller request and concurrency ceilings for a relay that spends a shared
 * credential.
 *
 * Deliberately in-memory and therefore per warm instance, not per deployment:
 * an injected route holds no shared state, and adding one would mean a database
 * on the request path. What this stops is a runaway agent loop or a single
 * stolen token quietly draining a gateway budget; the hard ceiling belongs at
 * the gateway, where the budget actually lives.
 */

import { Sweeper } from "@/shared/sweep";

interface Caller {
  /** When the current counting window ends. */
  until: number;
  count: number;
  inFlight: number;
  /** Requests waiting for a slot, each handed the next one released. */
  waiting: (() => void)[];
}

interface RateLimitConfig {
  /** Requests one caller may start per window. */
  requests: number;
  windowMs: number;
  /** Requests one caller may have running at once. */
  concurrency: number;
  /** Requests one caller may have waiting for a slot rather than being refused, none by default. */
  queue?: number;
}

/** Why a request was refused, as the text the caller is shown. */
type RateLimitDenial = "rate" | "concurrency";

type Slot = ({ ok: true; release: () => void } | { ok: false; reason: RateLimitDenial }) &
  Disposable;

const denial = (reason: RateLimitDenial): Slot => ({
  ok: false,
  reason,
  [Symbol.dispose]: () => {},
});

export class RateLimiter {
  private readonly config: RateLimitConfig;
  private readonly callers = new Map<string, Caller>();
  private readonly sweeper = new Sweeper();

  constructor(config: RateLimitConfig) {
    this.config = config;
  }

  /**
   * Claims a slot for `caller`, or names why it could not, to be released once the request is done.
   * `cost` is what it spends of the budget, so a batch counts every operation it carries.
   */
  acquire(caller: string, cost = 1): Slot {
    const state = this.caller(caller, Date.now());

    if (state.inFlight >= this.config.concurrency) return denial("concurrency");
    if (state.count + cost > this.config.requests) return denial("rate");

    state.count += cost;
    state.inFlight++;

    return granted(state);
  }

  /** {@link acquire}, but waiting in line while the queue has room, charged up front. */
  async claim(caller: string, cost = 1): Promise<Slot> {
    const state = this.caller(caller, Date.now());

    if (state.inFlight < this.config.concurrency) return this.acquire(caller, cost);
    if (state.waiting.length >= (this.config.queue ?? 0)) return denial("concurrency");
    if (state.count + cost > this.config.requests) return denial("rate");

    state.count += cost;
    await new Promise<void>((resolve) => state.waiting.push(resolve));

    return granted(state);
  }

  private caller(caller: string, now: number): Caller {
    this.sweeper.run(this.callers, now, (value) => value.until <= now && value.inFlight === 0);

    const existing = this.callers.get(caller);

    // Rolled over in place rather than replaced, so a request still in flight
    // from the previous window keeps being counted against the concurrency cap.
    if (existing) {
      if (existing.until <= now) {
        existing.until = now + this.config.windowMs;
        existing.count = 0;
      }

      return existing;
    }

    const fresh: Caller = {
      until: now + this.config.windowMs,
      count: 0,
      inFlight: 0,
      waiting: [],
    };

    this.callers.set(caller, fresh);

    return fresh;
  }
}

/**
 * A slot held in `state`. Releasing it hands it straight to the next request in
 * line, if any, so nothing arriving later can take it first.
 */
function granted(state: Caller): Slot {
  let released = false;

  const release = () => {
    if (released) return;

    released = true;

    const next = state.waiting.shift();

    if (next) next();
    else state.inFlight--;
  };

  return { ok: true, release, [Symbol.dispose]: release };
}

/** Runs `work` in a slot, waiting for one where the limiter has a queue, and releasing it however it ends. */
export async function limited<T>(
  limiter: RateLimiter,
  caller: string,
  denied: (reason: RateLimitDenial) => Error,
  work: () => Promise<T>,
  cost = 1,
): Promise<T> {
  using slot = await limiter.claim(caller, cost);

  if (!slot.ok) throw denied(slot.reason);

  return await work();
}
