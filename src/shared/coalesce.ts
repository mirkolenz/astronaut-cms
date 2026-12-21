/**
 * One outbound call shared by everyone who would otherwise make it, in memory and per warm instance.
 * The several requests of one admin navigation make a single provider call and cannot race for a single-use result.
 * A TTL of zero joins callers to a call on its way and keeps nothing after it settles, a larger one also answers from the result.
 * A failure is forgotten at once, or kept for its own, usually shorter, TTL.
 */

import { Sweeper } from "@/shared/sweep";

/** How long a call is joined while it has not settled, which one of a cancelled request on Workers may never do. */
const PENDING_MS = 30_000;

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

    const entry: Entry<T> = { expiry: now + PENDING_MS, value: Promise.try(work) };

    this.entries.set(key, entry);

    const forget = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };

    // Without a window, neither a success nor a failure becomes what later callers read.
    entry.value.then(
      () => {
        if (this.ttlMs <= 0) forget();
        else entry.expiry = now + this.ttlMs;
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
