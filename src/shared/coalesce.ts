/**
 * One outbound call shared by everyone who would otherwise make it, in memory and per warm instance.
 * The several requests of one admin navigation make a single provider call and cannot race for a single-use result.
 * Only settled outcomes cross requests, never a promise, which Workers may hang or reject in another request.
 * A TTL of zero answers only those waiting for the call, a larger one also answers later callers.
 * A failure is forgotten at once, or kept for its own, usually shorter, TTL.
 */

import { sleep } from "@/shared/parallel";

/** How long a call is waited for, past the upstream timeout, since a cancelled request on Workers may never settle one. */
const PENDING_MS = 35_000;
const POLL_MS = 50;

interface Entry<T> {
  /** When the entry stops being worth reading. */
  expiry: number;
  /** How the call ended, unset while it runs. */
  outcome?: PromiseSettledResult<T>;
}

function unwrap<T>(outcome: PromiseSettledResult<T>): T {
  if (outcome.status === "rejected") throw outcome.reason;

  return outcome.value;
}

export class Coalesced<T> {
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly entries = new Map<string, Entry<T>>();

  constructor(ttlMs: number, failureTtlMs = 0) {
    this.ttlMs = ttlMs;
    this.failureTtlMs = failureTtlMs;
  }

  /** The result for `key`, computed only when nothing recent enough is there or on its way. */
  async run(key: string, work: () => Promise<T>): Promise<T> {
    for (;;) {
      const entry = this.entries.get(key);

      if (!entry || entry.expiry <= Date.now()) return this.call(key, work);

      // Polled on the caller's own timer, so nothing of the running request is awaited.
      while (!entry.outcome && entry.expiry > Date.now()) {
        await sleep(POLL_MS);
      }

      if (entry.outcome) return unwrap(entry.outcome);
    }
  }

  /** Answers with `value` from now on, whatever a call for `key` found. */
  settle(key: string, value: T): void {
    this.entries.set(key, {
      expiry: Date.now() + this.ttlMs,
      outcome: { status: "fulfilled", value },
    });
  }

  private async call(key: string, work: () => Promise<T>): Promise<T> {
    const now = Date.now();

    // Drop expired credentials rather than hold them until their key is asked for again.
    for (const [id, entry] of this.entries) {
      if (entry.expiry <= now) this.entries.delete(id);
    }

    const entry: Entry<T> = { expiry: now + PENDING_MS };

    this.entries.set(key, entry);

    const [outcome] = await Promise.allSettled([Promise.try(work)]);
    const ttlMs = outcome.status === "fulfilled" ? this.ttlMs : this.failureTtlMs;

    entry.outcome = outcome;
    entry.expiry = Date.now() + ttlMs;

    if (ttlMs <= 0 && this.entries.get(key) === entry) this.entries.delete(key);

    return unwrap(outcome);
  }
}

/** One entry's contents as a cache key, none where its listing does not name them. */
export const contentKey = ({
  collection,
  id,
  path,
  blob,
}: {
  collection: string;
  id: string;
  path: string;
  blob?: string;
}): string | undefined => (blob ? JSON.stringify([collection, id, path, blob]) : undefined);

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

  /** Answers with `value`, held under `key` as a copy, which keeps no text it was sliced from alive. */
  keep(key: string | undefined, value: T): T {
    if (key === undefined) return value;

    const copy = structuredClone(value);

    this.set(key, copy);

    return copy;
  }

  /** Stores `value` as the most recently used, a Map keeping insertion order. */
  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, value);

    const [oldest] = this.entries.keys();

    if (oldest !== undefined && this.entries.size > this.limit) this.entries.delete(oldest);
  }
}
