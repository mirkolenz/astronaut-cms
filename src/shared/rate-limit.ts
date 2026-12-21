/**
 * Per-caller request and concurrency ceilings for a relay that spends a shared credential.
 * In memory and per warm instance, since a shared store would sit on the request path, which stops
 * a runaway agent loop or a stolen token, while the hard ceiling belongs at the gateway.
 * A slot is a lease and nothing waits for one, since a cancelled request on Workers may never release it.
 */

import { Sweeper } from "@/shared/sweep";

/** How long a slot is held at most, past the slowest request, so one never released frees itself. */
export const LEASE_MS = 5 * 60_000;

/** The seconds a caller refused for want of a slot is asked to wait. */
const BUSY_WAIT = 2;

interface Lease {
  until: number;
}

interface Caller {
  /** When the current counting window ends. */
  until: number;
  count: number;
  leases: Set<Lease>;
}

interface RateLimitConfig {
  /** Requests one caller may start per window. */
  requests: number;
  windowMs: number;
  /** Requests one caller may have running at once, unbounded by default. */
  concurrency?: number;
}

/** Why a request was refused, as the text the caller is shown. */
type RateLimitDenial = "rate" | "concurrency";

type Slot = (
  | { ok: true; release: () => void }
  | { ok: false; reason: RateLimitDenial; retryAfter: number }
) &
  Disposable;

const denial = (reason: RateLimitDenial, retryAfter: number): Slot => ({
  ok: false,
  reason,
  retryAfter,
  [Symbol.dispose]: () => {},
});

const lapsed = (lease: Lease, now: number): boolean => lease.until <= now;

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
    const now = Date.now();
    const state = this.caller(caller, now);

    for (const lease of state.leases) {
      if (lapsed(lease, now)) state.leases.delete(lease);
    }

    if (state.leases.size >= (this.config.concurrency ?? Infinity)) {
      return denial("concurrency", BUSY_WAIT);
    }

    if (state.count + cost > this.config.requests) {
      return denial("rate", Math.ceil((state.until - now) / 1000));
    }

    const lease = { until: now + LEASE_MS };
    const release = () => void state.leases.delete(lease);

    state.count += cost;
    state.leases.add(lease);

    return { ok: true, release, [Symbol.dispose]: release };
  }

  private caller(caller: string, now: number): Caller {
    this.sweeper.run(
      this.callers,
      now,
      (value) => value.until <= now && value.leases.values().every((lease) => lapsed(lease, now)),
    );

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

    const fresh: Caller = { until: now + this.config.windowMs, count: 0, leases: new Set() };

    this.callers.set(caller, fresh);

    return fresh;
  }
}

/** Runs `work` in a slot, releasing it however it ends. */
export async function limited<T>(
  limiter: RateLimiter,
  caller: string,
  denied: (reason: RateLimitDenial, retryAfter: number) => Error,
  work: () => Promise<T>,
  cost = 1,
): Promise<T> {
  using slot = limiter.acquire(caller, cost);

  if (!slot.ok) throw denied(slot.reason, slot.retryAfter);

  return await work();
}
