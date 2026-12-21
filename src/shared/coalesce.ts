/**
 * One outbound call shared by everyone who would otherwise make it, in memory and per warm instance.
 * The several requests of one admin navigation make a single provider call and cannot race for a single-use result.
 * A TTL of zero joins callers to a call on its way and keeps nothing after it settles, a larger one also answers from the result.
 * A failure is forgotten at once, or kept for its own, usually shorter, TTL.
 */

import { Sweeper } from "@/shared/sweep";

interface Entry<T> {
  /** When the result stops being worth reusing. */
  expiry: number;
  value: Promise<T>;
}

export class Coalesced<T> {
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly entries = new Map<string, Entry<T>>();
  private readonly sweeper = new Sweeper();

  constructor(ttlMs: number, failureTtlMs = 0) {
    this.ttlMs = ttlMs;
    this.failureTtlMs = failureTtlMs;
  }

  /** The result for `key`, computed only when nothing recent enough is on its way. The promise is kept, so a caller arriving mid-flight joins it. */
  run(key: string, work: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const cached = this.entries.get(key);

    if (cached && cached.expiry > now) return cached.value;

    this.sweeper.run(this.entries, now, (entry) => entry.expiry <= now);

    // Held for the window, or, with none, for as long as the call is on its
    // way, which is what `forget` below then ends.
    const entry: Entry<T> = {
      expiry: this.ttlMs > 0 ? now + this.ttlMs : Infinity,
      value: Promise.try(work),
    };

    this.entries.set(key, entry);

    const forget = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };

    // Without a window, neither a success nor a failure becomes what later callers read.
    entry.value.then(
      () => {
        if (this.ttlMs <= 0) forget();
      },
      () => {
        if (this.failureTtlMs <= 0) forget();
        else entry.expiry = Date.now() + this.failureTtlMs;
      },
    );

    return entry.value;
  }
}

/** At most `limit` values, the least recently used dropped first. */
export class BoundedCache<T> {
  private readonly entries = new Map<string, T>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get(key: string): T | undefined {
    const value = this.entries.get(key);

    if (value !== undefined) this.set(key, value);

    return value;
  }

  /** Stores `value` as the most recently used, a Map keeping insertion order. */
  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, value);

    const [oldest] = this.entries.keys();

    if (oldest !== undefined && this.entries.size > this.limit) this.entries.delete(oldest);
  }
}

/** One key's calls, see {@link Queued}. */
interface Lane<T> {
  /** The call waiting for the running one to end, which a new caller joins. */
  queued: Promise<T> | null;
  /** Settles once the lane's last call has, however it ended. */
  settled: Promise<void>;
}

/** One call per key at a time. A caller joins the call queued behind the running one, never one already running, which may predate what it needs to see. */
export class Queued<T> {
  private readonly lanes = new Map<string, Lane<T>>();

  run(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(key);

    if (previous?.queued) return previous.queued;

    const lane: Lane<T> = { queued: null, settled: Promise.resolve() };
    const value = (previous?.settled ?? Promise.resolve()).then(() => {
      lane.queued = null;

      return work();
    });

    lane.queued = value;
    lane.settled = value.then(
      () => this.forget(key, lane),
      () => this.forget(key, lane),
    );
    this.lanes.set(key, lane);

    return value;
  }

  private forget(key: string, lane: Lane<T>): void {
    if (this.lanes.get(key) === lane) this.lanes.delete(key);
  }
}
